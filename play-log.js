// Play-log engine (game format 2, used from the 2026-27 season on).
// Plain JS; load after lineup-core.js. Adds functions to window.LineupCore.
//
// A format-2 game is:
//   game-info/<date>  { format: 2, started, ended, opponent, season, custom, periods: [...], ... }
//   events/<date>     { <id>: event, ... }   — ordered by event.seq (the order plays were entered)
//
// Event types (all have id, seq, type):
//   period_start { period, label, length (sec), lineup: [ids] }
//   period_end   { period, clock (sec remaining) }
//   sub          { out: [ids], in: [ids], clock (sec remaining) | null, needsPlacement? }
//   shot         { team: 'vt'|'opp', pts: 2|3, made, shooter? (vt), x?, y? (ft; vt only; null = unseen),
//                  reb?: 'vt'|'opp'|'none', ballTo?: 'vt'|'opp'|'expired', andOne? }
//   ft           { team, shooter? (vt), made, idx, of, oneAndOne?, reb?, ballTo? }
//   to           { team, player? (vt) }
//   expired      { team }               — time ran out on that team's possession
//   unknown      { team, pts? }         — a possession the logger didn't see; filled in later from the Review list.
//                                         pts (optional) = points scored on it, if known. Always ends that team's possession.
//   foul         { }                    — (no longer logged) older 'foul on the floor' notes; ignored by all stats
//   garbage      { clock }              — garbage time starts here
//   media        { mark: 16|12|8|4 }    — media timeout (only used by the SUT sheet)
//   adjust       { team, pts }          — manual score correction
//   score_reset  { }                    — scoreboard back to 0-0 (exhibitions). Points before it still count
//                                         toward +/- and lineup stats; only the displayed score restarts.
// Any event that ended a team's possession carries poss: 'vt'|'opp'. possVoid: true means
// "that possession change didn't actually happen" and it is not counted.

(function () {
    const C = window.LineupCore;

    const sortEvents = (raw) => Object.values(raw || {}).filter(Boolean).sort((a, b) => a.seq - b.seq);

    const STANDARD_PERIODS = (n) => Array.from({ length: n }, (_, i) =>
        i < 2 ? { label: i === 0 ? '1st' : '2nd', length: 1200 } : { label: i === 2 ? 'OT' : `${i - 1}OT`, length: 300 });

    const periodLabelOf = (info, period) => info?.periods?.[period - 1]?.label || C.periodLabel(period);

    const clockText = (sec) => (sec === null || sec === undefined ? '?:??' : C.formatSeconds(sec));

    // 3-point geometry (NCAA men): half court 50 ft wide, basket 5.25 ft from the baseline.
    const BASKET = { x: 25, y: 5.25 };
    // NCAA men's rules 1-7: 22' 1 3/4" from the centre of the basket to the OUTSIDE edge of the line, 21' 7 7/8" in the corners.
    const ARC_R = (22 * 12 + 1.75) / 12;     // 22.1458 ft
    const CORNER_X = (21 * 12 + 7.875) / 12; // 21.6563 ft
    const CORNER_Y = BASKET.y + Math.sqrt(ARC_R * ARC_R - CORNER_X * CORNER_X);
    const isThree = (x, y) => {
        if (x === null || x === undefined) return null;
        if (y <= CORNER_Y) return Math.abs(x - BASKET.x) >= CORNER_X;
        return Math.hypot(x - BASKET.x, y - BASKET.y) >= ARC_R;
    };

    // Shot zones for the zone tables. Shots logged as a 2 or 3 keep that value even if the spot is near the line.
    const ZONES = ['At the rim', 'Paint', 'Midrange', 'Corner 3', 'Above-break 3'];
    const shotZone = (s) => {
        if (s.x === null || s.x === undefined) return null;
        if (s.pts === 3) return s.y <= CORNER_Y + 4 && Math.abs(s.x - BASKET.x) >= CORNER_X - 1 ? 'Corner 3' : 'Above-break 3';
        const d = Math.hypot(s.x - BASKET.x, s.y - BASKET.y);
        if (d <= 4.5) return 'At the rim';
        if (s.x >= 19 && s.x <= 31 && s.y <= 19) return 'Paint';
        return 'Midrange';
    };
    const zoneSummary = (shots) => {
        const rows = ZONES.map(zone => ({ zone, fga: 0, fgm: 0, pts: 0 }));
        shots.forEach(s => {
            const z = shotZone(s); if (!z) return;
            const r = rows.find(x => x.zone === z);
            r.fga++; if (s.made) { r.fgm++; r.pts += s.pts; }
        });
        const total = rows.reduce((a, r) => a + r.fga, 0);
        return rows.map(r => ({ ...r, pct: r.fga ? r.fgm / r.fga : null, pps: r.fga ? r.pts / r.fga : null, share: total ? r.fga / total : 0 }));
    };

    const emptyPlayer = () => ({ fga: 0, fgm: 0, tpa: 0, tpm: 0, fta: 0, ftm: 0, tov: 0, pts: 0 });

    /**
     * Turn a format-2 game into stints in the same shape LineupCore.buildSegments produces,
     * plus per-player shooting/turnover stats on each stint and a list of our shots.
     *
     * opts.current  include the still-open stint (for live views)
     */
    const buildPlayLog = (info, rawEvents, roster, opts = {}) => {
        const events = sortEvents(rawEvents);
        const segments = [], warnings = [], shots = [];
        const score = { vt: 0, opp: 0 };        // running total, used for all stats
        let resetAt = { vt: 0, opp: 0 };        // running total at the last scoreboard reset
        const periodScores = {};                // points by period: { 1: { vt, opp }, ... }
        const addPeriodPts = (team, pts) => { const p = periodScores[period] || (periodScores[period] = { vt: 0, opp: 0 }); p[team] += pts; };
        const poss = { vt: 0, opp: 0 };
        let lineup = null, period = 0, garbage = false, seg = null;
        const review = { unplacedSubs: [], unseenShots: [], unknownPoss: [] };

        const open = (clock) => {
            seg = {
                lineup: lineup ? [...lineup] : [], period, startClock: clock,
                startScore: { ...score }, stats: C.EMPTY_STATS(), playerStats: {}, isGarbageTime: garbage
            };
        };
        const close = (clock, extra = {}) => {
            if (!seg) return;
            const s = seg; seg = null;
            let seconds = s.startClock === null || clock === null ? null : s.startClock - clock;
            if (seconds !== null && seconds < 0) {
                warnings.push(`${periodLabelOf(info, s.period)}: the clock goes backwards from ${clockText(s.startClock)} to ${clockText(clock)}. Check the time on that sub.`);
                seconds = 0;
            }
            const happened = (seconds || 0) > 0 || score.vt !== s.startScore.vt || score.opp !== s.startScore.opp ||
                Object.values(s.stats.vt).some(Boolean) || Object.values(s.stats.opponent).some(Boolean) || extra.isCurrent;
            if (!happened) return;
            if (s.lineup.length !== 5) { warnings.push(`${periodLabelOf(info, s.period)}: a stretch was played without five players on the floor.`); return; }
            const label = periodLabelOf(info, s.period);
            segments.push({
                lineup: s.lineup, period: s.period, seconds,
                startTime: `${clockText(s.startClock)} ${label}`, endTime: extra.isCurrent ? 'Current' : `${clockText(clock)} ${label}`,
                startScore: s.startScore, endScore: { ...score }, stats: s.stats, playerStats: s.playerStats,
                isGarbageTime: s.isGarbageTime, ...extra
            });
        };
        const ps = (id) => { if (!seg) return emptyPlayer(); return seg.playerStats[id] || (seg.playerStats[id] = emptyPlayer()); };
        const side = (team) => (team === 'vt' ? 'vt' : 'opponent');
        const countPoss = (e) => { if (e.poss && !e.possVoid) { poss[e.poss]++; if (seg) seg.stats[side(e.poss)].possessions++; } };
        const countReb = (e) => {
            if (e.made || !e.reb || e.reb === 'none' || !seg) return;
            const shooterSide = e.team, rebSide = e.reb;
            if (rebSide === shooterSide) seg.stats[side(rebSide)].offensiveRebounds++;
            else seg.stats[side(rebSide)].defensiveRebounds++;
        };
        const outsideStint = (e) => { if (!seg) warnings.push(`A ${e.type === 'ft' ? 'free throw' : e.type} was logged between periods.`); };

        events.forEach(e => {
            switch (e.type) {
                case 'period_start':
                    close(null);
                    period = e.period; lineup = [...(e.lineup || [])];
                    open(e.length);
                    break;
                case 'period_end':
                    close(e.clock);
                    break;
                case 'sub': {
                    if (e.needsPlacement) review.unplacedSubs.push(e);
                    close(e.clock ?? null);
                    const base = lineup || [];
                    lineup = base.filter(id => !(e.out || []).includes(id)).concat(e.in || []);
                    if (period) open(e.clock ?? null);
                    break;
                }
                case 'garbage':
                    close(e.clock ?? null); garbage = true; if (period) open(e.clock ?? null);
                    break;
                case 'shot': {
                    outsideStint(e);
                    if (e.made) { score[e.team] += e.pts; addPeriodPts(e.team, e.pts); }
                    if (e.team === 'vt' && e.shooter !== undefined && e.shooter !== null) {
                        const p = ps(e.shooter);
                        p.fga++; if (e.pts === 3) p.tpa++;
                        if (e.made) { p.fgm++; p.pts += e.pts; if (e.pts === 3) p.tpm++; }
                        shots.push({ id: e.id, x: e.x ?? null, y: e.y ?? null, made: !!e.made, pts: e.pts, shooter: e.shooter,
                            lineup: lineup ? [...lineup] : [], period, garbage });
                        if (e.x === null || e.x === undefined) review.unseenShots.push(e);
                    }
                    countReb(e); countPoss(e);
                    break;
                }
                case 'ft':
                    outsideStint(e);
                    if (e.made) { score[e.team] += 1; addPeriodPts(e.team, 1); }
                    if (e.team === 'vt' && e.shooter !== undefined && e.shooter !== null) {
                        const p = ps(e.shooter); p.fta++; if (e.made) { p.ftm++; p.pts++; }
                    }
                    countReb(e); countPoss(e);
                    break;
                case 'to':
                    outsideStint(e);
                    if (seg) seg.stats[side(e.team)].turnovers++;
                    if (e.team === 'vt' && e.player !== undefined && e.player !== null) ps(e.player).tov++;
                    countPoss(e);
                    break;
                case 'expired':
                    countPoss(e);
                    break;
                case 'unknown':
                    outsideStint(e);
                    if (e.pts) { score[e.team] += e.pts; addPeriodPts(e.team, e.pts); }
                    review.unknownPoss.push(e);
                    countPoss(e);
                    break;
                case 'adjust':
                    score[e.team] += e.pts; addPeriodPts(e.team, e.pts);
                    break;
                case 'score_reset':
                    resetAt = { ...score };
                    break;
                default:
                    break;
            }
        });

        if (seg) {
            if (opts.current && !info?.ended) close(null, { isCurrent: true });
            else close(null);
        }
        if (review.unknownPoss.length) warnings.push(`${review.unknownPoss.length} ${review.unknownPoss.length > 1 ? 'possessions still need' : 'possession still needs'} an outcome filled in. Shooting and turnover numbers leave those out until then.`);
        if (review.unplacedSubs.length) warnings.push(`${review.unplacedSubs.length} ${review.unplacedSubs.length > 1 ? 'subs still need' : 'sub still needs'} to be placed. Lineup stats near an unplaced sub are approximate until it's placed.`);

        review.media = mediaReview(events);

        // displayScore is what the scoreboard shows (restarts at each reset); score is the full running total.
        const displayScore = { vt: score.vt - resetAt.vt, opp: score.opp - resetAt.opp };
        return { segments, warnings, shots, score, displayScore, periodScores, possessions: poss, lineup, period, review, events };
    };

    /**
     * Media timeouts to fix, for Review. Only checked once the game has at least one media mark (so games logged
     * before marking started, and scrimmages, stay quiet). Per 20-minute half: a mark is missing once the half has
     * ended or the last clock entered is past its window (under 16 is missing once the clock is under 12:00, and so on);
     * the half is also flagged if its marks are not in order (16, 12, 8, 4 from first to last) or one repeats.
     */
    const mediaReview = (evs) => {
        if (!evs.some(e => e.type === 'media')) return [];
        const out = [];
        evs.forEach((e, i) => {
            if (e.type !== 'period_start' || e.period > 2 || e.length !== 1200) return;
            let ended = false, last = 1200;
            const marks = [], plays = [];
            for (let j = i + 1; j < evs.length; j++) {
                const x = evs[j];
                if (x.type === 'period_start' || x.type === 'period_end') { ended = true; break; }
                if (x.type === 'media') marks.push(x); else plays.push(x);
                if (typeof x.clock === 'number') last = x.clock;
            }
            // The clock at each mark, when known: a sub entered during that stoppage (right after the mark, before the
            // next play) gives the time; otherwise the last clock entered before it is an upper bound. A mark whose
            // clock is already past its window has the wrong number; suggest the window the clock falls in.
            const suggest = {};
            marks.forEach(m => {
                const k = evs.indexOf(m);
                let clock = null;
                for (let j = k + 1; j < evs.length && (evs[j].type === 'sub' || evs[j].type === 'media'); j++) if (typeof evs[j].clock === 'number') { clock = evs[j].clock; break; }
                if (clock === null) for (let j = k - 1; j > i; j--) if (typeof evs[j].clock === 'number') { clock = evs[j].clock; break; }
                if (clock !== null && clock < (m.mark - 4) * 60) suggest[m.id] = { clock, mark: [16, 12, 8, 4].find(mk => clock < mk * 60 && clock >= (mk - 4) * 60) || 4 };
            });
            const have = marks.map(m => (suggest[m.id] ? suggest[m.id].mark : m.mark));
            const missing = [16, 12, 8, 4].filter(m => !have.includes(m) && (ended || last < (m - 4) * 60));
            const ordered = !Object.keys(suggest).length && marks.every((m, k) => k === 0 || m.mark < marks[k - 1].mark);
            if (missing.length || !ordered) out.push({ period: e.period, label: e.label || (e.period === 1 ? '1st' : '2nd'), startSeq: e.seq, marks, missing, ordered, suggest });
        });
        return out;
    };

    /**
     * Stops and SUTs. A stop = an opponent possession that ends with no points and no free throws attempted
     * (defensive rebound, turnover, ball out of bounds to VT, time expired). Sending them to the line is never a
     * stop, even when they miss every free throw. Three stops in a row = one SUT, then the count toward the next
     * one starts over (six straight stops = two SUTs). Runs start fresh each period.
     * A possession not seen, with no points entered, ends the run until it is filled in from Review.
     */
    const sutTracker = (rawEvents) => {
        const list = [], byPeriod = {}, media = [], ends = [];
        const score = { vt: 0, opp: 0 };
        const poss = { vt: 0, opp: 0 };   // possessions finished so far, whole game
        let period = 0, run = 0, total = 0, plays = [], last = null;
        const ptsOf = (e) => (e.type === 'shot' && e.made ? e.pts : e.type === 'ft' && e.made ? 1 : e.type === 'unknown' ? e.pts || 0 : 0);
        sortEvents(rawEvents).forEach(e => {
            if (e.type === 'period_start') { period = e.period; run = 0; plays = []; last = null; byPeriod[period] = 0; return; }
            if (e.type === 'period_end') { ends.push({ period, after: list.length, score: { ...score }, poss: { ...poss } }); return; }
            if (e.type === 'media') { media.push({ period, mark: e.mark, after: list.length, score: { ...score }, poss: { ...poss } }); return; }
            if (e.type === 'score_reset') { score.vt = 0; score.opp = 0; return; }
            if (e.type === 'adjust') { score[e.team] += e.pts; return; }
            if (!['shot', 'ft', 'to', 'expired', 'unknown'].includes(e.type)) return;
            score[e.team] += ptsOf(e);
            const ended = e.poss && !e.possVoid;
            if (e.team === 'opp') {
                plays.push(e);
                // Technical free throws: "Didn't happen" was pressed and it was VT's ball, so they belong to no opponent possession.
                if (e.possVoid && e.type === 'ft' && last === 'opp') plays = [];
            }
            if (!ended) return;
            last = e.poss;
            if (e.poss === 'vt' || e.poss === 'opp') poss[e.poss]++;
            if (e.poss !== 'opp') return;
            const pts = plays.reduce((a, p) => a + ptsOf(p), 0);
            const unseen = plays.some(p => p.type === 'unknown' && (p.pts === undefined || p.pts === null));
            const fta = plays.filter(p => p.type === 'ft').length;
            const stop = pts === 0 && fta === 0 && !unseen;
            const item = { n: list.length + 1, period, stop, unseen, pts, fta, plays, sut: null };
            list.push(item);
            plays = [];
            run = stop ? run + 1 : 0;
            if (run && run % 3 === 0) {
                total++; byPeriod[period]++;
                list.slice(-3).forEach(p => { p.sut = total; });
            }
        });
        return { list, byPeriod, total, run, toward: run ? ((run - 1) % 3) + 1 : 0, media, ends, poss: { ...poss }, score: { ...score } };
    };

    // Works for both formats. raw = events (format 2) or lineup-changes (format 1).
    const buildGame = (info, raw, roster, opts = {}) => {
        if (info?.format === 2) return buildPlayLog(info, raw, roster, opts);
        const legacy = C.buildSegments(raw, roster, {
            startingLineup: info?.startingLineup,
            current: opts.current ? opts.legacyCurrent : undefined
        });
        return { ...legacy, shots: [], review: { unplacedSubs: [], unseenShots: [], unknownPoss: [], media: [] } };
    };

    const dataPath = (info, date) => (info?.format === 2 ? `events/${date}` : `lineup-changes/${date}`);

    // Usage rate: USG% = 100 × (FGA + 0.44×FTA + TOV) × (Team MP / 5) / (MP × (Team FGA + 0.44×Team FTA + Team TOV))
    // Team MP = 5 × minutes in the selected stints. Only format-2 games have the shot data.
    const usageRows = (segments, roster) => {
        const players = {}, team = { ...emptyPlayer(), plusMinus: 0 };
        let teamSeconds = 0, tracked = false;
        segments.forEach(seg => {
            if (seg.seconds) teamSeconds += seg.seconds;
            // Individual +/-: the score margin of every stint the player was on the floor for
            const pm = (seg.endScore.vt - seg.startScore.vt) - (seg.endScore.opp - seg.startScore.opp);
            team.plusMinus += pm;
            seg.lineup.forEach(id => {
                const p = players[id] || (players[id] = { id, seconds: 0, plusMinus: 0, ...emptyPlayer() });
                if (seg.seconds) p.seconds += seg.seconds;
                p.plusMinus += pm;
            });
            if (!seg.playerStats) return;
            tracked = true;
            Object.entries(seg.playerStats).forEach(([id, s]) => {
                const p = players[id] || (players[id] = { id: +id, seconds: 0, plusMinus: 0, ...emptyPlayer() });
                Object.keys(s).forEach(k => { p[k] += s[k]; team[k] += s[k]; });
            });
        });
        const teamMP = 5 * teamSeconds / 60;
        const teamUse = team.fga + 0.44 * team.fta + team.tov;
        const rows = Object.values(players).filter(p => p.seconds > 0 || p.fga || p.fta || p.tov).map(p => {
            const mp = p.seconds / 60;
            const use = p.fga + 0.44 * p.fta + p.tov;
            const usg = tracked && mp > 0 && teamUse > 0 ? 100 * use * (teamMP / 5) / (mp * teamUse) : null;
            return { ...p, name: roster.find(r => r.id === +p.id)?.name || `#${p.id}`, mp, usg };
        }).sort((a, b) => roster.findIndex(r => r.id === +a.id) - roster.findIndex(r => r.id === +b.id));
        return { rows, team: { ...team, mp: teamMP }, tracked };
    };

    // On/off: how the team did with each player on the floor vs on the bench.
    // Bench time counts only games the player played in (segments need a `date`).
    const onOffRows = (segments, roster) => {
        const blank = () => ({ seconds: 0, pf: 0, pa: 0, poss: 0, oposs: 0 });
        const add = (a, s) => {
            a.seconds += s.seconds || 0;
            a.pf += s.endScore.vt - s.startScore.vt; a.pa += s.endScore.opp - s.startScore.opp;
            a.poss += s.stats?.vt?.possessions || 0; a.oposs += s.stats?.opponent?.possessions || 0;
        };
        const played = {};
        segments.forEach(s => s.lineup.forEach(id => { (played[id] || (played[id] = new Set())).add(s.date); }));
        const finish = (a) => {
            const margin = a.pf - a.pa, mp = a.seconds / 60;
            return { ...a, mp, margin, per40: mp > 0 ? margin / mp * 40 : null };
        };
        return Object.entries(played).map(([id, dates]) => {
            const on = blank(), off = blank();
            segments.forEach(s => { if (dates.has(s.date)) add(s.lineup.includes(+id) ? on : off, s); });
            const o = finish(on), f = finish(off);
            return {
                id: +id, name: roster.find(r => r.id === +id)?.name || `#${id}`, games: dates.size, on: o, off: f,
                diff: o.per40 !== null && f.per40 !== null ? o.per40 - f.per40 : null
            };
        }).sort((a, b) => roster.findIndex(r => r.id === a.id) - roster.findIndex(r => r.id === b.id));
    };

    Object.assign(C, { onOffRows, sortEvents, STANDARD_PERIODS, periodLabelOf, clockText, isThree, BASKET, ARC_R, CORNER_X, CORNER_Y,
        buildPlayLog, sutTracker, buildGame, dataPath, usageRows, ZONES, shotZone, zoneSummary });
})();
