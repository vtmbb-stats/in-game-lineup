// The managers' SUT sheet, filled out from the play log. One SVG drawing, used on sut.html and for the PDF.
//   Circle = stop, X = the opponent scored, ? = possession not seen. A box around three circles = one SUT.
(function () {
    const C = window.LineupCore;
    const W = 1056, H = 816, X0 = 38, CELL = 39.2, ROW_Y = [92, 222, 352, 482], CH = 54;
    const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    // What goes under a box: up to two short lines, plus a dot per free throw (filled = made, open = missed).
    const boxNotes = (p) => {
        const lines = [], end = p.plays[p.plays.length - 1];
        const fts = p.plays.filter(e => e.type === 'ft');
        const made = p.plays.filter(e => e.type === 'shot' && e.made);
        if (p.plays.some(e => (e.type === 'shot' || e.type === 'ft') && !e.made && e.reb === 'opp')) lines.push('OReb');
        if (p.unseen) lines.push('not seen');
        else if (made.length) lines.push(made.map(e => `O${e.pts}${e.andOne ? 'F' : ''}`).join(' '));
        else if (end?.type === 'to') lines.push('TO');
        else if (fts.length) lines.push(fts.some(e => e.oneAndOne) ? 'Bonus' : 'FT');
        else if (end?.type === 'expired') lines.push('Time');
        else if (end?.type === 'unknown') lines.push(`${p.pts} pts`);
        else lines.push('X');
        return { lines, fts: fts.map(e => !!e.made) };
    };

    const svg = ({ sut, info, opponent, date }) => {
        const o = [];
        const text = (x, y, s, size = 12, extra = '') => o.push(`<text x="${x}" y="${y}" font-family="helvetica" font-size="${size}" fill="#000" ${extra}>${esc(s)}</text>`);
        const mid = 'text-anchor="middle"', bold = 'font-weight="bold"';
        const line = (x1, y1, x2, y2, w = 1, c = '#000') => o.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${c}" stroke-width="${w}"/>`);
        const rect = (x, y, w, h, fill = 'none', sw = 1, c = '#000') => o.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}" stroke="${c}" stroke-width="${sw}"/>`);
        const cell = (n) => ({ x: X0 + ((n - 1) % 25) * CELL, y: ROW_Y[Math.floor((n - 1) / 25)] });
        const INK = '#1d3f8f', SUT = '#c64600';

        rect(0, 0, W, H, '#fff', 0, '#fff');
        text(W / 2, 40, 'Virginia Tech Hokies', 16, `${mid} ${bold}`);
        text(X0, 70, `OPPONENT: ${opponent}`, 14, bold);
        text(X0 + 25 * CELL, 70, date, 12, 'text-anchor="end"');

        for (let n = 1; n <= 100; n++) {
            const { x, y } = cell(n), p = sut.list[n - 1], cx = x + CELL / 2, cy = y + CH / 2;
            rect(x, y, CELL, CH);
            text(cx, cy + 4.5, n, 12, `${mid} ${bold}`);
            if (!p) continue;
            if (p.unseen) text(cx + 12, y + 14, '?', 14, `${mid} ${bold}`);
            else if (p.stop) o.push(`<ellipse cx="${cx}" cy="${cy}" rx="15" ry="20" fill="none" stroke="${INK}" stroke-width="2"/>`);
            else { line(x + 5, y + 7, x + CELL - 5, y + CH - 7, 2, INK); line(x + CELL - 5, y + 7, x + 5, y + CH - 7, 2, INK); }
            const { lines, fts } = boxNotes(p);
            lines.forEach((l, i) => text(cx, y + CH + 14 + i * 12, l, l.length > 5 ? 8.5 : 11, mid));
            fts.forEach((made, i) => o.push(`<circle cx="${cx + (i - (fts.length - 1) / 2) * 10}" cy="${y + CH + 14 + lines.length * 12 - 4}" r="3.5" fill="${made ? '#000' : '#fff'}" stroke="#000" stroke-width="1"/>`));
        }

        // A box around each SUT, split where it runs onto the next row
        for (let k = 1; k <= sut.total; k++) {
            const ns = sut.list.filter(p => p.sut === k && p.n <= 100).map(p => p.n);
            const rows = {};
            ns.forEach(n => { const r = Math.floor((n - 1) / 25); (rows[r] || (rows[r] = [])).push(n); });
            Object.values(rows).forEach(r => { const a = cell(r[0]); rect(a.x + 2, a.y - 4, r.length * CELL - 4, CH + 8, 'none', 3, SUT); });
        }

        // Media timeouts (M1-M4) and period ends, drawn after the last possession before them
        const breakLine = (after, label) => {
            if (after < 1 || after > 100) return;
            const { x, y } = cell(after);
            line(x + CELL, y - 10, x + CELL, y + CH + 22, 2.5);
            text(x + CELL, y - 13, label, 10, `${after % 25 === 0 ? 'text-anchor="end"' : mid} ${bold}`);
        };
        const lastEnd = sut.ends[sut.ends.length - 1];
        sut.media.forEach(m => breakLine(m.after, `U${m.mark}`));
        sut.ends.forEach(e => { if (e !== lastEnd || !info?.ended) breakLine(e.after, e.period === 1 ? 'HALF' : `END ${C.periodLabelOf(info, e.period)}`); });

        // SUT totals
        const cols = [0, 78, 168, 268, 358, 448];      // media timeout table columns
        const half = cols[5], X2 = X0 + 13 * CELL, y = 592;
        const extra = Object.entries(sut.byPeriod).filter(([p]) => +p > 2).map(([p, n]) => `${C.periodLabelOf(info, +p)}: ${n}`);
        [[X0, 'SUTS - FIRST HALF', 1], [X2, 'SUTS - SECOND HALF', 2]].forEach(([x, title, p]) => {
            rect(x, y, half, 18, '#bfbfbf'); text(x + half / 2, y + 13, title, 11, `${mid} ${bold}`);
            rect(x, y + 18, half, 26);
            const n = sut.byPeriod[p];
            text(x + half / 2, y + 37, [n === undefined ? '' : n, ...(p === 2 ? extra : [])].filter(v => v !== '').join('     '), 17, `${mid} ${bold}`);
        });

        // Media timeout tables. Each timeout row is the game so far at that timeout: POSS = VT possessions,
        // SCORE = VT-opponent, VT PPP / OPP PPP = each team's points per possession (the opponent's from its own
        // possession count, which isn't shown). TOTALS = that half only.
        let missing = false;
        [[X0, 'MEDIA TIMEOUTS - FIRST HALF', 1], [X2, 'MEDIA TIMEOUTS - SECOND HALF', 2]].forEach(([x, title, period]) => {
            const T = y + 50, RH = 15.5, tw = cols[5];
            rect(x, T, tw, RH, '#bfbfbf'); text(x + tw / 2, T + 11.5, title, 10, `${mid} ${bold}`);
            const row = (i, vals, isBold) => vals.forEach((v, c) => {
                rect(x + cols[c], T + RH * i, cols[c + 1] - cols[c], RH, i % 2 === 0 && i < 7 ? '#f0f0f0' : 'none');
                text(x + (cols[c] + cols[c + 1]) / 2, T + RH * i + 11.5, v, 10, `${mid} ${isBold || c === 0 ? bold : ''}`);
            });
            row(1, ['', 'POSS', 'SCORE', 'VT PPP', 'OPP PPP'], true);
            const before = sut.ends.find(e => e.period === period - 1);
            const start = period === 1 ? { after: 0, score: { vt: 0, opp: 0 } } : before;
            const end = sut.ends.find(e => e.period === period);
            const marks = sut.media.filter(m => m.period === period).concat(end ? [{ ...end, mark: 0 }] : []);
            const zero = { vt: 0, opp: 0 };
            const ppp = (pts, n) => (n > 0 ? (pts / n).toFixed(2) : '-');
            // From snapshot a (or the opening tip) to snapshot b
            const vals = (a, b) => {
                const s0 = a ? a.score : zero, p0 = a ? a.poss || zero : zero;
                const pv = b.poss.vt - p0.vt, po = b.poss.opp - p0.opp;
                return [pv, `${b.score.vt - s0.vt}-${b.score.opp - s0.opp}`, ppp(b.score.vt - s0.vt, pv), ppp(b.score.opp - s0.opp, po)];
            };
            [16, 12, 8, 4, 0].forEach((mk, i) => {
                const m = marks.find(q => q.mark === mk);
                if (!m && end && mk) missing = true;
                row(i + 2, [mk ? `U${mk}` : 'END', ...(m && m.poss ? vals(null, m) : ['', '', '', ''])]);
            });
            row(7, ['TOTALS', ...(start && end && end.poss ? vals(period === 1 ? null : start, end) : ['', '', '', ''])], true);
        });
        let fy = y + 188;
        text(X0, fy, 'Circle = stop.  X through the box = opponent scored or went to the free-throw line.  X below = missed shot.  Orange box = SUT.  Free throws: filled dot = made, open dot = missed.  F = fouled on the make.', 8.5);
        fy += 11; text(X0, fy, 'Media timeout rows show the whole game up to that timeout: POSS = VT possessions, SCORE = VT-opponent, PPP = points per possession for each team.  TOTALS = this half only.', 8.5);
        if (missing) text(X0, fy + 11, 'A blank timeout row was not marked during the game.', 8.5);
        if (sut.list.length > 100) text(X0, fy + 22, `${sut.list.length - 100} possessions after number 100 are not drawn, but their SUTs are counted.`, 8.5);
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="SUT sheet">${o.join('')}</svg>`;
    };

    const loadScript = (src) => new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('PDF tools did not load'));
        document.head.appendChild(s);
    });
    const download = async (opts) => {
        if (!window.jspdf) await loadScript('https://unpkg.com/jspdf@2.5.2/dist/jspdf.umd.min.js');
        if (!window.svg2pdf) await loadScript('https://unpkg.com/svg2pdf.js@2.2.4/dist/svg2pdf.umd.min.js');
        const doc = new window.jspdf.jsPDF({ orientation: 'landscape', unit: 'pt', format: 'letter' });
        const holder = document.createElement('div');
        holder.style.cssText = 'position:absolute;left:-10000px;top:0';
        holder.innerHTML = svg(opts);
        document.body.appendChild(holder);
        try { await (window.svg2pdf.svg2pdf || window.svg2pdf)(holder.firstChild, doc, { x: 0, y: 0, width: 792, height: 612 }); } finally { holder.remove(); }
        doc.save(`SUT-Sheet-${opts.opponent.replace(/[^A-Za-z0-9]+/g, '-')}-${opts.date}.pdf`);
    };

    window.SutSheet = { svg, download };
})();
