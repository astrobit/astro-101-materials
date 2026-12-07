'use strict';
/////////////////////////////////////////////////////////////////////////
//
// Expert TA to Canvas Grade Sync
// Copyright (c) 2025-2026, Brian W. Mulligan
//
// Reads Expert TA gradebook CSVs and Canvas gradebook export CSVs, matches
// students by ID (Expert TA "ID" column = Canvas "SIS User ID"), and writes
// Canvas CSVs that can be imported under Grades -> Import.
// Everything runs in the browser; no data leaves the page.
//
/////////////////////////////////////////////////////////////////////////

// ---------- Configuration ----------

// Expert TA layout: row 1 = titles, row 2 = weights, students from row 3,
// columns: last name, first name, email, ID, then one column per assignment.
const ETA = { LNAME: 0, FNAME: 1, EMAIL: 2, ID: 3, FIRST_SCORE: 4, FIRST_STUDENT_ROW: 2 };

// Canvas columns that identify a student and must stay in an import file.
const CANVAS_IDENTITY = ['student', 'id', 'sis user id', 'sis login id', 'integration id', 'root account', 'section'];
// Canvas computed (read-only) columns that shouldn't be offered as targets.
const CANVAS_READ_ONLY = /\b(current|final|unposted current|unposted final|override)\s+(points|score|grade)\b/i;

const DEFAULT_ID_PATTERN = '^A\\d{8}$';
const STORE = {
    mapping: 'etaCanvasSync.mapping.v1', idPattern: 'etaCanvasSync.idPattern.v1',
    postfix: 'etaCanvasSync.postfix.v1', gradeFlag: 'etaCanvasSync.gradeFlag.v2',
    complete: 'etaCanvasSync.completeColumns.v1', flagIgnore: 'etaCanvasSync.flagIgnore.v1',
    keep: 'etaCanvasSync.keepCanvas.v1', overrides: 'etaCanvasSync.overrides.v1',
    rosterView: 'etaCanvasSync.rosterView.v1',
};

// ---------- State ----------

const state = {
    etaFiles: [],          // File objects, in the order added
    canvasFiles: [],
    fileInfo: new Map(),   // File -> { text } or { error }
    eta: null,             // merged Expert TA data: { titles, students }
    canvas: [],            // parsed Canvas files
    canvasPeople: [],      // unique Canvas students across all Canvas files
    canvasOnly: [],        // Canvas students no Expert TA record matched
    mapping: {},           // Expert TA title -> Canvas column title ('' = don't import)
    accepted: new Set(),   // keys of Expert TA students whose suggested match was ticked
    outputs: [],           // last built files
    complete: new Set(loadStoredEarly('etaCanvasSync.completeColumns.v1')),   // Canvas columns graded complete/incomplete
    flagIgnore: new Set(loadStoredEarly('etaCanvasSync.flagIgnore.v1')),      // Canvas columns left out of the grade-change check
    // "<SIS User ID>|<Canvas column>" where the instructor chose to keep a higher Canvas grade.
    // Applies only while the Canvas grade is higher than the Expert TA grade.
    keep: new Set(loadStoredEarly('etaCanvasSync.keepCanvas.v1')),
    // Matches set by hand on the Students tab: Expert TA record key -> Canvas SIS User ID,
    // or null for "not in Canvas". These take priority over every automatic rule.
    overrides: new Map(Object.entries(loadObjectEarly('etaCanvasSync.overrides.v1'))),
};
function loadObjectEarly(key) {
    try { const v = JSON.parse(localStorage.getItem(key)); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch (e) { return {}; }
}
const keepKey = (person, canvasTitle) => person.id + '|' + canvasTitle;
function loadStoredEarly(key) {
    try { return JSON.parse(localStorage.getItem(key)) || []; } catch (e) { return []; }
}
let loadGeneration = 0;

const $ = (sel) => document.querySelector(sel);

function el(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (v == null || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
        else if (k in node && typeof v !== 'string') node[k] = v;
        else node.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) {
        if (c == null || c === false) continue;
        node.append(c instanceof Node ? c : String(c));
    }
    return node;
}

function loadStored(key, fallback) {
    try {
        const v = localStorage.getItem(key);
        return v == null ? fallback : JSON.parse(v);
    } catch (e) {
        return fallback;
    }
}

function saveStored(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* storage unavailable */ }
}

// ---------- Text helpers ----------

const normId = (s) => String(s ?? '').replace(/\s+/g, '').toUpperCase();
const normText = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
// Assignment titles differ between the systems, e.g. Expert TA "(02) HW 1 - Modeling with Mathematics"
// and Canvas "Homework 1: Modeling with Mathematics (42508314)". These helpers reduce both to
// comparable words and an optional kind+number key such as "homework 1".
const TITLE_ABBREV = { hw: 'homework', hwk: 'homework', hmwk: 'homework', qz: 'quiz', ex: 'exam', ch: 'chapter', chap: 'chapter', ws: 'worksheet' };
const TITLE_STOP = new Set(['a', 'an', 'and', 'the', 'of', 'to', 'in', 'on', 'for', 'with', 'phys', 'physics']);
function titleWords(s) {
    const t = normText(String(s).replace(/^\s*\(\d+\)\s*/, '').replace(/\(\d+\)\s*$/, ''));
    return t.split(' ').filter(Boolean).map((w) => TITLE_ABBREV[w] || w)
        .join(' ').replace(/\b([a-z]+)(\d+)\b/g, '$1 $2').split(' ');
}
function titleKey(words) {
    const m = words.join(' ').match(/\b(homework|quiz|exam|test|lab|worksheet|chapter|unit|module|assignment)\s+(\d+)\b/);
    return m ? `${m[1]} ${Number(m[2])}` : '';
}
function bestTitleMatch(etaTitle, canvasList) {
    const ew = titleWords(etaTitle);
    const key = titleKey(ew);
    if (key) {
        const hits = canvasList.filter((t) => titleKey(titleWords(t)) === key);
        return hits.length === 1 ? hits[0] : '';
    }
    const eset = new Set(ew.filter((w) => !TITLE_STOP.has(w)));
    let best = '', bestScore = 0, tie = false;
    for (const t of canvasList) {
        const cw = titleWords(t);
        if (titleKey(cw)) continue; // numbered Canvas items only match numbered Expert TA items
        const cset = new Set(cw.filter((w) => !TITLE_STOP.has(w)));
        if (!cset.size || !eset.size) continue;
        let common = 0;
        for (const w of cset) if (eset.has(w)) common++;
        const score = common / Math.max(cset.size, Math.min(eset.size, cset.size + 2));
        if (score > bestScore) { best = t; bestScore = score; tie = false; } else if (score === bestScore) tie = true;
    }
    return bestScore >= 0.75 && !tie ? best : '';
}

function toScore(v) {
    const s = String(v ?? '').trim().replace(/%$/, '');
    if (s === '') return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
}

function baseName(fileName) {
    return fileName.replace(/\.csv$/i, '');
}

// True if a and b differ by one insertion, deletion, substitution or swap of neighbours.
function oneEditApart(a, b) {
    if (a === b) return false;
    const la = a.length, lb = b.length;
    if (Math.abs(la - lb) > 1) return false;
    if (la === lb) {
        const diffs = [];
        for (let i = 0; i < la; i++) if (a[i] !== b[i]) { diffs.push(i); if (diffs.length > 2) return false; }
        if (diffs.length === 1) return true;
        return diffs.length === 2 && diffs[1] === diffs[0] + 1 && a[diffs[0]] === b[diffs[1]] && a[diffs[1]] === b[diffs[0]];
    }
    const [s, l] = la < lb ? [a, b] : [b, a];
    let i = 0, j = 0, skipped = false;
    while (i < s.length && j < l.length) {
        if (s[i] === l[j]) { i++; j++; continue; }
        if (skipped) return false;
        skipped = true; j++;
    }
    return true;
}

// ---------- CSV ----------
//
// Parses RFC 4180 CSV. Every field's text is kept exactly as written
// (leading spaces and tabs included), "" inside quotes becomes ", and the
// line ending and byte-order mark are remembered so the file can be written
// back the same way.

function parseCSV(text) {
    let bom = '';
    if (text.charCodeAt(0) === 0xFEFF) { bom = '﻿'; text = text.slice(1); }
    const eolMatch = text.match(/\r\n|\n|\r/);
    const eol = eolMatch ? eolMatch[0] : '\r\n';

    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    const n = text.length;
    for (let i = 0; i < n; i++) {
        const c = text[i];
        if (inQuotes) {
            if (c === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; }
                else inQuotes = false;
            } else {
                field += c;
            }
        } else if (c === '"') {
            inQuotes = true;
        } else if (c === ',') {
            row.push(field); field = '';
        } else if (c === '\r' || c === '\n') {
            row.push(field); field = '';
            rows.push(row); row = [];
            if (c === '\r' && text[i + 1] === '\n') i++;
        } else {
            field += c;
        }
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return { rows, eol, bom };
}

// Quote a field when it holds a comma, quote or line break, or starts or ends
// with whitespace, so programs that trim unquoted fields keep it intact
// (this is what keeps the leading whitespace of "    Points Possible").
function csvField(value) {
    const s = value == null ? '' : String(value);
    if (/[",\r\n]/.test(s) || /^\s|\s$/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
}

function toCSV(rows, eol = '\r\n', bom = '') {
    return bom + rows.map((r) => r.map(csvField).join(',')).join(eol) + eol;
}

// ---------- Expert TA ----------

function parseETA(text, fileName) {
    const { rows } = parseCSV(text);
    if (!rows.length) throw new Error('The file is empty.');
    const header = rows[0];
    const cols = [];
    const seen = new Set();
    for (let c = ETA.FIRST_SCORE; c < header.length; c++) {
        const title = header[c].trim();
        if (/^averages?$/i.test(title)) continue; // per-student average column
        if (title && !seen.has(title)) { seen.add(title); cols.push({ c, title }); }
    }
    if (!cols.length) throw new Error("This doesn't look like an Expert TA gradebook (no assignment columns found).");
    if (header.some((h) => /^sis user id$/i.test(h.trim()))) {
        throw new Error('This looks like a Canvas gradebook. Add it on the Canvas side.');
    }

    const students = [];
    for (let r = ETA.FIRST_STUDENT_ROW; r < rows.length; r++) {
        const row = rows[r];
        const cell = (c) => (row[c] ?? '').trim();
        if (row.every((v) => !v.trim())) continue;
        if (cell(ETA.LNAME).toLowerCase() === 'averages') continue;
        const scores = {};
        for (const { c, title } of cols) scores[title] = toScore(row[c]);
        students.push({
            lname: cell(ETA.LNAME), fname: cell(ETA.FNAME), email: cell(ETA.EMAIL),
            rawId: row[ETA.ID] ?? '', scores,
        });
    }
    return { fileName, titles: cols.map((x) => x.title), students };
}

// Combine Expert TA files. The same person in several files (same ID and name)
// becomes one record keeping the best score per assignment. Different people
// who typed the same ID stay separate and are flagged as duplicates.
function mergeETA(files) {
    const titles = [];
    const titleSeen = new Set();
    const byKey = new Map();
    for (const f of files) {
        for (const t of f.titles) if (!titleSeen.has(t)) { titleSeen.add(t); titles.push(t); }
        for (const s of f.students) {
            const id = normId(s.rawId);
            const nameKey = normText(s.lname) + '|' + normText(s.fname);
            const key = id ? `id:${id}|${nameKey}` : `noid:${s.email.toLowerCase() || nameKey}`;
            let rec = byKey.get(key);
            if (!rec) {
                rec = { key, id, rawId: s.rawId, lname: s.lname, fname: s.fname, email: s.email, emails: [], files: [], scores: {} };
                byKey.set(key, rec);
            }
            if (!rec.files.includes(f.fileName)) rec.files.push(f.fileName);
            const em = s.email.toLowerCase();
            if (em && !rec.emails.includes(em)) rec.emails.push(em);
            for (const [t, v] of Object.entries(s.scores)) {
                const old = rec.scores[t];
                if (!(t in rec.scores) || (v != null && (old == null || v > old))) rec.scores[t] = v;
            }
        }
    }
    const students = [...byKey.values()];
    const idCount = new Map();
    for (const s of students) if (s.id) idCount.set(s.id, (idCount.get(s.id) || 0) + 1);
    for (const s of students) s.duplicate = !!s.id && idCount.get(s.id) > 1;
    students.sort((a, b) => (a.lname + ' ' + a.fname).localeCompare(b.lname + ' ' + b.fname));
    return { titles, students };
}

// ---------- Canvas ----------

function parseCanvas(text, fileName) {
    const csv = parseCSV(text);
    const header = csv.rows[0] || [];
    const find = (name) => header.findIndex((h) => h.trim().toLowerCase() === name);
    const col = {
        student: find('student'), id: find('id'), sisId: find('sis user id'),
        login: find('sis login id'), section: find('section'),
    };
    if (col.sisId < 0) throw new Error('No "SIS User ID" column found. Is this a Canvas gradebook export?');

    const identity = new Set(header.map((h, i) => (CANVAS_IDENTITY.includes(h.trim().toLowerCase()) ? i : -1)).filter((i) => i >= 0));
    let assign = header.map((h, idx) => ({ idx, title: h.trim() }))
        .filter((c) => /\(\d+\)$/.test(c.title));
    if (!assign.length) {
        assign = header.map((h, idx) => ({ idx, title: h.trim() }))
            .filter((c) => c.title && !identity.has(c.idx) && !CANVAS_READ_ONLY.test(c.title));
    }

    // "Points Possible" row (Canvas indents it with spaces)
    const ppRow = csv.rows.find((row, r) => r > 0 && (row[0] ?? '').trim().toLowerCase() === 'points possible');
    const pointsPossible = new Map();
    if (ppRow) for (const a of assign) { const v = toScore(ppRow[a.idx]); if (v != null) pointsPossible.set(a.idx, v); }

    const students = [];
    csv.rows.forEach((row, r) => {
        if (r === 0) return;
        const raw = (row[col.sisId] ?? '').trim();
        if (!raw) return; // "Points Possible", posting-policy rows, test student
        students.push({
            row: r, rawId: raw, id: normId(raw),
            name: (row[col.student] ?? '').trim(),
            login: col.login >= 0 ? (row[col.login] ?? '').trim() : '',
            section: col.section >= 0 ? (row[col.section] ?? '').trim() : '',
        });
    });
    return { fileName, csv, col, identity, assign, students, pointsPossible };
}

function canvasNameParts(name) {
    const i = name.indexOf(',');
    if (i >= 0) return { last: normText(name.slice(0, i)), first: normText(name.slice(i + 1)) };
    const parts = normText(name).split(' ');
    return { last: parts.pop() || '', first: parts.join(' ') };
}

function firstNamesMatch(a, b) {
    if (!a || !b) return false;
    if (a === b) return true;
    const fa = a.split(' ')[0], fb = b.split(' ')[0];
    return fa === fb || (fa.length >= 3 && fb.length >= 3 && (fa.startsWith(fb) || fb.startsWith(fa)));
}

// Common nicknames; each line is one group of names that can stand for each other.
const NICKNAME_GROUPS = `
robert bob bobby rob robbie bert | william bill billy will willy liam | richard rick ricky rich dick
james jim jimmy jamie | john johnny jack jon | joseph joe joey jose | michael mike mikey mick
christopher chris topher kit | christina chris tina christy | christine chris tina | christian chris
katherine kate katie kathy kat kay | kathryn kate katie kathy kat | catherine cathy cate katie cat
elizabeth liz lizzie beth betty eliza libby | margaret maggie meg peggy marge greta | jennifer jen jenny
jessica jess jessie | rebecca becky becca | samuel sam sammy | samantha sam sammy | alexander alex xander al
alexandra alex lexi sandra | alexis lexi alex | benjamin ben benny | daniel dan danny | danielle dani
david dave davey | edward ed eddie ted ned | nicholas nick nicky nico | matthew matt | andrew andy drew
anthony tony | thomas tom tommy | steven steve | stephen steve | timothy tim timmy | jonathan jon jonny
nathan nate | nathaniel nate nathan | patrick pat | patricia pat patty trish | gregory greg | jeffrey jeff
kenneth ken kenny | ronald ron ronnie | donald don donnie | douglas doug | gabriel gabe | gabriela gabby gabi
gabriella gabby gabi | isabella bella izzy | isabel bella izzy | madison maddie maddy | abigail abby abbie
victoria vicky tori | zachary zach zack | joshua josh | jacob jake | raymond ray | francisco frank paco pancho
francis frank | frederick fred freddie | guillermo memo will | alejandro alex | eduardo eddie lalo
roberto beto | alberto beto al | jesus chuy | ignacio nacho | enrique kike | dorothy dot dottie
deborah debbie deb | debra debbie deb | susan sue suzy | pamela pam | cynthia cindy | sandra sandy
barbara barb | carolyn carol | judith judy | philip phil | phillip phil | russell russ | randall randy
bradley brad | jeremy jerry | gerald jerry | lawrence larry | harold harry | henry hank harry
charles charlie chuck | anderson andy | mason | olivia liv | emily em | emma em | sophia sophie
jacqueline jackie | michelle shelly | ashley ash | megan meg | amanda mandy | melissa missy mel
nancy nan | gloria glo | helen nell | marilyn | janice jan | joan joanie | lauren laurie | olivia liv
`.split(/[|\n]/).map((g) => g.trim().split(/\s+/)).filter((g) => g.length > 1 && g[0]);
const NICKNAMES = new Map();
NICKNAME_GROUPS.forEach((g, i) => g.forEach((n) => NICKNAMES.set(n, (NICKNAMES.get(n) || []).concat(i))));
const isNickname = (a, b) => a !== b && (NICKNAMES.get(a) || []).some((g) => (NICKNAMES.get(b) || []).includes(g));

// How well an Expert TA student's name fits a Canvas student. Names are compared without
// capitals, accents or punctuation. level 3 = same name, 2 = strong, 1 = weak, null = no fit.
function nameEvidence(s, p) {
    const eL = normText(s.lname), eF = normText(s.fname);
    const pL = p.last, pF = p.first;
    if (!pL) return null;
    const eF1 = eF.split(' ')[0], pF1 = pF.split(' ')[0];
    const compact = (x) => x.replace(/[^a-z]/g, '');
    const lastSame = eL === pL || (!!eL && compact(eL) === compact(pL))
        || (!!eL && eL.split(' ').some((w) => w.length >= 3 && pL.split(' ').includes(w)));

    if (eL && eL === pL && eF1 && (eF === pF || eF1 === pF1)) return { level: 3, why: 'same name' };
    if (eL && eF && compact(eF) === compact(pL) && (eL === pF || eL.split(' ')[0] === pF1)) {
        return { level: 2, why: 'same name, first and last swapped' };
    }
    if (lastSame && eF1) {
        if (eF1 === pF1) return { level: 2, why: 'same name' };
        if (isNickname(eF1, pF1)) return { level: 2, why: `same last name; “${eF1}” is a nickname for “${pF1}”` };
        if (eF1.length >= 3 && pF1.length >= 3 && (eF1.startsWith(pF1) || pF1.startsWith(eF1))) return { level: 2, why: 'same last name; shortened first name' };
        if (pF.split(' ').slice(1).includes(eF1)) return { level: 2, why: 'same last name; goes by middle name' };
        if (eF1[0] === pF1[0]) return { level: 1, why: 'same last name and first initial' };
    }
    if (eF1 && eF1 === pF1 && eL.length >= 4 && oneEditApart(eL, pL)) return { level: 1, why: 'same first name; last name differs by one letter' };

    // A username typed in a name field, e.g. "jsmith", "smithj", "johnsmith", or the NetID
    const login = p.login.toLowerCase().split('@')[0];
    const pl = compact(pL), pf = compact(pF1);
    const userForms = [pf + pl, pf[0] + pl, pl + pf[0], pl + pf].filter((x) => x.length >= 4);
    for (const field of [s.fname, s.lname, s.fname + s.lname]) {
        const raw = String(field).toLowerCase().replace(/\s+/g, '');
        if (!raw) continue;
        if (login && raw === login) return { level: 2, why: 'NetID entered as name' };
        const letters = raw.replace(/[^a-z]/g, '');
        if (letters.length >= 4 && userForms.includes(letters) && !(eL === pL && eF1 === pF1)) {
            return { level: 2, why: `name “${field.trim()}” looks like a username for this student` };
        }
    }
    if (lastSame && !eF1) return { level: 1, why: 'same last name' };
    return null;
}

// ---------- Matching ----------

// Split an ID into its letter prefix and digits: "a 05240067" -> { prefix: 'A', digits: '05240067', num: '5240067' }.
// Returns null when the text isn't letter-plus-digits (e.g. a NetID or an email address).
function idParts(raw) {
    const m = normId(raw).match(/^([A-Z]?)(\d{1,12})$/);
    return m ? { prefix: m[1], digits: m[2], num: m[2].replace(/^0+/, '') || '0' } : null;
}

// Compare two equal-length digit strings and describe the typos that turn one into the other:
// neighbouring digits swapped, or a digit off by one. At most two typos, and at most one
// digit that is wrong in some other way. Returns null if they don't look like typos of each other.
function digitTypos(typed, real) {
    if (typed.length !== real.length || typed === real) return null;
    const notes = [];
    let other = 0;
    for (let i = 0; i < real.length; i++) {
        if (typed[i] === real[i]) continue;
        if (i + 1 < real.length && typed[i] === real[i + 1] && typed[i + 1] === real[i]) {
            notes.push(`digits ${i + 1}–${i + 2} swapped (${typed[i]}${typed[i + 1]} instead of ${real[i]}${real[i + 1]})`);
            i++;
        } else if (Math.abs(typed[i] - real[i]) === 1) {
            notes.push(`digit ${i + 1} off by one (${typed[i]} instead of ${real[i]})`);
        } else {
            other++;
            notes.push(`digit ${i + 1} wrong (${typed[i]} instead of ${real[i]})`);
        }
    }
    return notes.length <= 2 && other <= 1 ? notes : null;
}

function namesAgree(s, p) {
    return normText(s.lname) === p.last && firstNamesMatch(normText(s.fname), p.first);
}
// Clearly a different person: neither the last name nor the first name matches
function namesConflict(s, p) {
    if (!p.last || !s.lname) return false;
    return normText(s.lname) !== p.last && !firstNamesMatch(normText(s.fname), p.first);
}

function buildCanvasIndex() {
    const people = new Map();
    state.canvas.forEach((f, fileIdx) => {
        for (const st of f.students) {
            let p = people.get(st.id);
            if (!p) {
                p = { id: st.id, rawId: st.rawId, name: st.name, login: st.login, section: st.section, refs: [], parts: idParts(st.rawId), ...canvasNameParts(st.name) };
                people.set(st.id, p);
            }
            p.refs.push({ fileIdx, row: st.row });
        }
    });
    const byNum = new Map();
    const byLogin = new Map();
    const add = (map, k, p) => { if (!k) return; if (!map.has(k)) map.set(k, []); map.get(k).push(p); };
    for (const p of people.values()) {
        if (p.parts) add(byNum, p.parts.num, p);
        add(byLogin, p.login.toLowerCase().split('@')[0], p);
    }
    return { byId: people, people: [...people.values()], byNum, byLogin };
}

// Safe corrections that are matched automatically (the ID check still lists them so the
// student can be asked to fix their ID): letter A left out, leading zeros left out, or the
// NetID / email address typed instead of the ID. Lower-case letters and spaces are already
// handled by normId when IDs are compared directly.
function autoCorrect(s, idx, taken) {
    const usable = (p) => p && (!taken.has(p) || namesAgree(s, p)) && !namesConflict(s, p);
    const parts = idParts(s.rawId);
    if (parts) {
        const hits = (idx.byNum.get(parts.num) || []).filter((p) => !parts.prefix || p.parts.prefix === parts.prefix);
        if (hits.length === 1 && usable(hits[0])) {
            const p = hits[0];
            const how = [];
            if (!parts.prefix && p.parts.prefix) how.push(`left out the “${p.parts.prefix}”`);
            if (parts.digits.length < p.parts.digits.length) how.push('left out leading zeros');
            if (how.length) return { person: p, how: 'ID ' + how.join(' and ') };
        }
    }
    const raw = s.rawId.toLowerCase().replace(/\s+/g, '');
    const local = raw.split('@')[0];
    if (local && /[a-z]/.test(local)) {
        const hits = idx.byLogin.get(local) || [];
        if (hits.length === 1 && usable(hits[0])) {
            return { person: hits[0], how: raw.includes('@') ? 'Entered email address instead of ID' : 'Entered NetID instead of ID' };
        }
    }
    return null;
}

// Does the typed ID look like a typo of some Canvas student's ID? Those are left for the instructor to confirm.
function idLooksLikeTypo(s, idx, taken) {
    const parts = idParts(s.rawId);
    if (!parts || parts.num.length < 4) return false;
    return idx.people.some((p) => {
        if (!p.parts || taken.has(p)) return false;
        const real = p.parts.digits;
        return (parts.num.length <= real.length && !!digitTypos(parts.num.padStart(real.length, '0'), real))
            || oneEditApart(parts.num, p.parts.num);
    });
}

// Fallbacks when the ID is blank or doesn't match anything: the email address, then the name.
function matchByEmailOrName(s, idx, taken) {
    const lead = s.rawId.trim() ? 'ID not recognized' : 'No ID entered';
    const email = s.email.toLowerCase().trim();
    const local = email.split('@')[0];
    if (local) {
        const exact = idx.people.filter((p) => !taken.has(p) && p.login.toLowerCase() === email);
        const hits = exact.length ? exact : (idx.byLogin.get(local) || []).filter((p) => !taken.has(p));
        if (hits.length === 1 && !namesConflict(s, hits[0])) {
            return { person: hits[0], how: `${lead}; matched by email address` };
        }
    }
    const same = idx.people.filter((p) => !taken.has(p) && (nameEvidence(s, p) || {}).level === 3);
    if (same.length === 1) return { person: same[0], how: `${lead}; matched by name` };
    return null;
}

function findSuggestion(s, idx, taken) {
    const votes = new Map();   // person -> reasons
    const weight = new Map();  // person -> total strength of the reasons
    const vote = (p, why, w = 2) => {
        if (!p || taken.has(p)) return;
        const v = votes.get(p) || [];
        if (v.includes(why)) return;
        v.push(why);
        votes.set(p, v);
        weight.set(p, (weight.get(p) || 0) + w);
    };
    const parts = idParts(s.rawId);
    if (parts && parts.num.length >= 4) {
        for (const p of idx.people) {
            if (!p.parts) continue;
            if (p.id === s.id) { vote(p, 'same ID as Canvas', 2); continue; }
            const real = p.parts.digits;
            if (parts.num.length <= real.length) {
                const typos = digitTypos(parts.num.padStart(real.length, '0'), real);
                if (typos) { vote(p, 'ID typo: ' + typos.join(', '), 3); continue; }
            }
            if (oneEditApart(parts.num, p.parts.num)) vote(p, 'ID has an extra or missing digit', 1);
        }
    }
    const local = s.email.toLowerCase().split('@')[0];
    if (local) (idx.byLogin.get(local) || []).forEach((p) => vote(p, 'email matches Canvas login', 3));
    for (const p of idx.people) {
        const n = nameEvidence(s, p);
        if (n) vote(p, n.why, n.level);
    }

    const ranked = [...votes.keys()].sort((a, b) => weight.get(b) - weight.get(a));
    if (!ranked.length) return null;
    const person = ranked[0];
    const top = weight.get(person);
    const tied = ranked.filter((p) => weight.get(p) === top).length;
    return tied > 1 ? { ambiguous: true, count: tied } : { person, reasons: votes.get(person) };
}

function computeMatches() {
    const students = state.eta ? state.eta.students : [];
    const idx = buildCanvasIndex();
    state.canvasPeople = idx.people;
    const taken = new Set();
    // Matches set by hand come first
    for (const s of students) {
        s.manual = false;
        s.manualNone = false;
        if (!state.overrides.has(s.key)) continue;
        const v = state.overrides.get(s.key);
        if (v === null) { s.manual = true; s.manualNone = true; continue; }
        const p = idx.byId.get(v);
        if (p) { s.manual = true; s.manualPerson = p; taken.add(p); } // a student no longer in Canvas: ignore
    }
    for (const s of students) {
        s.matchHow = null;
        s.matchedBy = null;
        s.nameConflict = null;
        s.duplicateOwner = false;
        if (s.manual) {
            s.match = s.manualNone ? null : s.manualPerson;
            if (s.match) { s.matchHow = 'Matched by you on the Students tab'; s.matchedBy = 'manual'; }
            continue;
        }
        s.match = s.id && !s.duplicate ? idx.byId.get(s.id) || null : null;
        // The ID belongs to a Canvas student with a completely different name (e.g. a classmate's ID)
        if (s.match && namesConflict(s, s.match)) { s.nameConflict = s.match; s.match = null; }
        if (s.match) taken.add(s.match);
    }
    // Several Expert TA students typed the same ID: give it to the one whose
    // name matches the Canvas student, if exactly one does.
    const dupGroups = new Map();
    for (const s of students) if (s.duplicate && !s.manual) dupGroups.set(s.id, (dupGroups.get(s.id) || []).concat(s));
    for (const [id, group] of dupGroups) {
        const p = idx.byId.get(id);
        if (!p) continue;
        const owners = group.filter((s) => normText(s.lname) === p.last && firstNamesMatch(normText(s.fname), p.first));
        if (owners.length === 1) { owners[0].match = p; owners[0].duplicateOwner = true; taken.add(p); }
    }
    for (const s of students) {
        if (s.match || s.manual || s.duplicate || s.nameConflict) continue;
        const hit = autoCorrect(s, idx, taken);
        if (hit) { s.match = hit.person; s.matchHow = hit.how; taken.add(hit.person); }
    }
    // ID blank or unrecognisable (and not a likely typo): try the email address, then the name
    for (const s of students) {
        if (s.match || s.manual || s.duplicate || s.nameConflict || idLooksLikeTypo(s, idx, taken)) continue;
        const hit = matchByEmailOrName(s, idx, taken);
        if (hit) { s.match = hit.person; s.matchHow = hit.how; s.matchedBy = 'fallback'; taken.add(hit.person); }
    }
    for (const s of students) {
        s.suggestion = !s.match && !s.manual && idx.people.length ? findSuggestion(s, idx, taken) : null;
    }
    state.canvasOnly = idx.people.filter((p) => !taken.has(p));
    // forget ticked suggestions that no longer apply
    for (const key of [...state.accepted]) {
        const s = students.find((x) => x.key === key);
        if (!s || !s.suggestion || !s.suggestion.person) state.accepted.delete(key);
    }
}

// ---------- Loading files ----------

async function reloadAll() {
    const gen = ++loadGeneration;
    const etaParsed = [];
    const canvasParsed = [];
    const messages = [];

    for (const f of state.etaFiles) {
        try {
            const p = parseETA(await f.text(), f.name);
            etaParsed.push(p);
            state.fileInfo.set(f, { text: `${p.students.length} students · ${p.titles.length} assignments` });
        } catch (e) {
            state.fileInfo.set(f, { error: e.message });
        }
    }
    for (const f of state.canvasFiles) {
        try {
            const p = parseCanvas(await f.text(), f.name);
            canvasParsed.push(p);
            state.fileInfo.set(f, { text: `${p.students.length} students · ${p.assign.length} assignment columns` });
        } catch (e) {
            state.fileInfo.set(f, { error: e.message });
        }
    }
    if (gen !== loadGeneration) return; // a newer load started

    state.eta = etaParsed.length ? mergeETA(etaParsed) : null;
    state.canvas = canvasParsed;
    state.outputs = [];
    computeMatches();

    if (state.eta && canvasParsed.length && canvasTitles().length === 0) {
        messages.push({ type: 'warn', text: 'No assignment columns were found in the Canvas files. Create the assignments in Canvas, then export the gradebook again.' });
    }
    renderFileLists();
    renderMessages(messages);
    renderMapping();
    renderSuggestions();
    renderResults();
    renderIdCheck();
    renderGradeFlags();
    renderStudents();
    updateFileNamePreview();
}

function addFiles(kind, fileList) {
    const list = kind === 'eta' ? state.etaFiles : state.canvasFiles;
    for (const f of fileList) {
        if (!/\.csv$/i.test(f.name) && f.type !== 'text/csv') {
            toast(`${f.name} isn't a CSV file and was skipped.`);
            continue;
        }
        if (list.some((x) => x.name === f.name && x.size === f.size && x.lastModified === f.lastModified)) continue;
        list.push(f);
    }
    reloadAll();
}

function removeFile(kind, file) {
    const list = kind === 'eta' ? state.etaFiles : state.canvasFiles;
    const i = list.indexOf(file);
    if (i >= 0) list.splice(i, 1);
    state.fileInfo.delete(file);
    reloadAll();
}

// ---------- Rendering: files ----------

function renderFileLists() {
    for (const kind of ['eta', 'canvas']) {
        const list = kind === 'eta' ? state.etaFiles : state.canvasFiles;
        const ul = $(`#${kind}-list`);
        ul.replaceChildren(...list.map((f) => {
            const info = state.fileInfo.get(f) || {};
            return el('li', {},
                el('div', { class: 'ftext' },
                    el('span', { class: 'fname', text: f.name }),
                    el('span', { class: 'finfo' + (info.error ? ' error' : ''), text: info.error || info.text || 'Reading…' })),
                el('button', {
                    type: 'button', class: 'icon-btn', title: 'Remove', 'aria-label': `Remove ${f.name}`,
                    onclick: () => removeFile(kind, f), text: '×',
                }));
        }));
    }
}

function renderMessages(messages) {
    $('#load-messages').replaceChildren(...messages.map((m) => el('p', { class: `note ${m.type}`, text: m.text })));
}

// ---------- Rendering: assignment mapping ----------

function canvasTitles() {
    const out = [];
    const seen = new Set();
    for (const f of state.canvas) for (const a of f.assign) if (!seen.has(a.title)) { seen.add(a.title); out.push(a.title); }
    return out;
}

function defaultMapping(etaTitle, titles) {
    const saved = loadStored(STORE.mapping, {})[etaTitle];
    if (saved !== undefined && (saved === '' || titles.includes(saved))) return saved;
    return bestTitleMatch(etaTitle, titles);
}

function renderMapping() {
    const ready = !!state.eta && state.canvas.length > 0;
    $('#mapping-empty').hidden = ready;
    $('#mapping-wrap').hidden = !ready;
    $('#build-btn').disabled = !ready;
    if (!ready) return;

    const titles = canvasTitles();
    for (const t of state.eta.titles) {
        const cur = state.mapping[t];
        if (cur === undefined || (cur !== '' && !titles.includes(cur))) state.mapping[t] = defaultMapping(t, titles);
    }

    const body = $('#mapping-body');
    body.replaceChildren(...state.eta.titles.map((t) => {
        const select = el('select', { 'aria-label': `Canvas column for ${t}` },
            el('option', { value: '', text: '— Don’t import —' }),
            titles.map((ct) => el('option', { value: ct, text: ct })));
        select.value = state.mapping[t];
        select.addEventListener('change', () => {
            state.mapping[t] = select.value;
            const saved = loadStored(STORE.mapping, {});
            saved[t] = select.value;
            saveStored(STORE.mapping, saved);
            updateMappingStatus();
        });
        const complete = el('input', { type: 'checkbox', class: 'complete-box', 'aria-label': `${t}: graded complete/incomplete in Canvas` });
        complete.addEventListener('change', () => {
            const c = state.mapping[t];
            if (!c) return;
            if (complete.checked) state.complete.add(c); else state.complete.delete(c);
            saveStored(STORE.complete, [...state.complete]);
            updateMappingStatus();
        });
        return el('tr', { 'data-title': t },
            el('td', { text: t }),
            el('td', { class: 'arrow', 'aria-hidden': 'true', text: '→' }),
            el('td', {}, select, el('span', { class: 'dup-warning', hidden: true }), el('span', { class: 'dup-warning blank-warning', hidden: true })),
            el('td', { class: 'center' }, complete));
    }));
    updateMappingStatus();
}

function updateMappingStatus() {
    if (!state.eta) return;
    const counts = new Map();
    for (const t of state.eta.titles) {
        const c = state.mapping[t];
        if (c) counts.set(c, (counts.get(c) || []).concat(t));
    }
    const skipBlanks = document.querySelector('input[name="blank-mode"]:checked').value === 'skip';
    const students = state.eta.students;
    let mapped = 0;
    for (const tr of $('#mapping-body').children) {
        const t = tr.dataset.title;
        const c = state.mapping[t];
        const select = tr.querySelector('select');
        const warn = tr.querySelector('.dup-warning');
        select.classList.toggle('is-mapped', !!c);
        const complete = tr.querySelector('.complete-box');
        complete.disabled = !c;
        complete.checked = !!c && state.complete.has(c);
        tr.classList.toggle('unmapped', !c);
        if (c) mapped++;
        const others = c ? counts.get(c).filter((x) => x !== t) : [];
        warn.hidden = others.length === 0;
        warn.textContent = others.length ? `Also chosen for “${others.join('”, “')}”. Each student's higher score will be used.` : '';
        // Not-yet-due assignments are blank for most students; entering 0 would zero the class.
        const inClass = students.filter((s) => t in s.scores);
        const withScore = inClass.filter((s) => s.scores[t] != null).length;
        const blankWarn = tr.querySelector('.blank-warning');
        const showBlank = !!c && !skipBlanks && inClass.length > 0 && withScore < inClass.length / 2;
        blankWarn.hidden = !showBlank;
        blankWarn.textContent = showBlank
            ? `Only ${withScore} of ${inClass.length} students have a score. The rest will get 0 unless you choose “Leave the Canvas grade unchanged” below.`
            : '';
    }
    $('#mapping-count').textContent = `${mapped} of ${state.eta.titles.length} assignments will be imported`;
    renderGradeFlags();
}

// ---------- Rendering: suggested matches ----------

function describeEta(s) {
    const name = [s.lname, s.fname].filter(Boolean).join(', ') || '(no name)';
    return name;
}

function renderSuggestions() {
    const block = $('#suggest-block');
    const note = $('#unmatched-note');
    const ready = !!state.eta && state.canvas.length > 0;
    if (!ready) { block.hidden = true; note.hidden = true; return; }

    const unmatched = state.eta.students.filter((s) => !s.match);
    const suggestible = unmatched.filter((s) => s.suggestion && s.suggestion.person);
    const rest = unmatched.length - suggestible.length;

    block.hidden = suggestible.length === 0;
    $('#suggest-list').replaceChildren(...suggestible.map((s) => {
        const p = s.suggestion.person;
        const box = el('input', { type: 'checkbox', checked: state.accepted.has(s.key) });
        box.addEventListener('change', () => {
            if (box.checked) state.accepted.add(s.key); else state.accepted.delete(s.key);
            renderGradeFlags();
            renderStudents();
        });
        return el('li', {}, el('label', {}, box, el('span', {},
            el('strong', { text: describeEta(s) }),
            ` (${s.email || 'no email'}) entered `, el('code', { text: s.rawId.trim() ? `“${s.rawId}”` : 'no ID' }),
            ' → Canvas: ', el('strong', { text: p.name }), ' ', el('code', { text: p.rawId }),
            el('span', { class: 'why', text: 'Why: ' + s.suggestion.reasons.join(', ') }))));
    }));

    note.hidden = rest === 0;
    note.textContent = rest
        ? `${rest} Expert TA student${rest === 1 ? '' : 's'} couldn't be matched to Canvas and won't be imported. See “Check for issues” for details.`
        : '';
}

$('#accept-all').addEventListener('click', () => {
    for (const s of state.eta.students) if (!s.match && s.suggestion && s.suggestion.person) state.accepted.add(s.key);
    renderSuggestions();
    renderGradeFlags();
    renderStudents();
});

for (const r of document.querySelectorAll('input[name="blank-mode"]')) r.addEventListener('change', updateMappingStatus);

// ---------- Building the Canvas files ----------

function buildOutputs() {
    const blankMode = document.querySelector('input[name="blank-mode"]:checked').value;
    const asPercent = $('#as-percent').checked;
    const onlyMapped = $('#only-mapped').checked;
    const maps = state.eta.titles.filter((t) => state.mapping[t]).map((t) => ({ etaTitle: t, canvasTitle: state.mapping[t] }));

    // Which Canvas student each Expert TA record writes to
    const targets = [];
    for (const s of state.eta.students) {
        if (s.match) targets.push({ s, person: s.match, viaSuggestion: false });
    }
    const directPeople = new Set(targets.map((t) => t.person));
    const conflicts = [];
    for (const s of state.eta.students) {
        if (s.match || !state.accepted.has(s.key) || !s.suggestion || !s.suggestion.person) continue;
        if (directPeople.has(s.suggestion.person)) { conflicts.push(s); continue; }
        targets.push({ s, person: s.suggestion.person, viaSuggestion: true });
    }

    const allChanges = [];
    const allKept = [];
    const outputs = state.canvas.map((f, fileIdx) => {
        const rows = f.csv.rows.map((r) => r.slice());
        const colOf = new Map(f.assign.map((a) => [a.title, a.idx]));
        const touchedCols = new Set();
        const updatedStudents = new Set();
        const written = new Map(); // "row:col" -> change, so the higher of two mapped scores wins
        const kept = new Map();    // "row:col" -> change the instructor chose not to make

        for (const { s, person } of targets) {
            for (const ref of person.refs) {
                if (ref.fileIdx !== fileIdx) continue;
                const row = rows[ref.row];
                for (const { etaTitle, canvasTitle } of maps) {
                    const col = colOf.get(canvasTitle);
                    if (col === undefined || !(etaTitle in s.scores)) continue; // assignment not in this student's class
                    let v = s.scores[etaTitle];
                    if (v == null) { if (blankMode === 'skip') continue; v = 0; }
                    if (state.complete.has(canvasTitle)) {
                        // complete/incomplete: any non-zero Expert TA score earns full points
                        v = v > 0 ? (f.pointsPossible.has(col) ? f.pointsPossible.get(col) : (asPercent ? 100 : v)) : 0;
                    } else if (asPercent && f.pointsPossible.has(col)) {
                        v = Math.round(v * f.pointsPossible.get(col)) / 100;
                    }
                    const k = ref.row + ':' + col;
                    if (written.has(k) && written.get(k).next >= v) continue;
                    const old = f.csv.rows[ref.row][col] ?? '';
                    const oldNum = toScore(old);
                    if (oldNum != null && v < oldNum && state.keep.has(keepKey(person, canvasTitle))) {
                        kept.set(k, { fileIdx, row: ref.row, col, s, person, assignment: canvasTitle, old, oldNum, next: v, kept: true });
                        continue;
                    }
                    written.set(k, { fileIdx, row: ref.row, col, s, person, assignment: canvasTitle, old, oldNum: toScore(old), next: v });
                    while (row.length <= col) row.push('');
                    row[col] = String(v);
                    touchedCols.add(col);
                    updatedStudents.add(ref.row);
                }
            }
        }

        let outRows = rows;
        if (onlyMapped) {
            const keep = [...f.identity, ...maps.map((m) => colOf.get(m.canvasTitle)).filter((c) => c !== undefined)];
            const cols = [...new Set(keep)].sort((a, b) => a - b);
            outRows = rows.map((r) => cols.map((c) => r[c] ?? ''));
        }
        const changes = [...written.values()].filter((c) => c.old.trim() !== String(c.next) && c.oldNum !== c.next);
        allChanges.push(...changes);
        for (const [k, c] of kept) if (!written.has(k)) allKept.push(c);
        return {
            source: f.fileName,
            fileIdx,
            text: toCSV(outRows, f.csv.eol, f.csv.bom),
            students: updatedStudents.size,
            changed: changes.length,
            columns: touchedCols.size,
        };
    });

    const notImported = state.eta.students.filter((s) => !s.match && !(state.accepted.has(s.key) && s.suggestion && s.suggestion.person && !conflicts.includes(s)));
    return { outputs, notImported, conflicts, mapCount: maps.length, changes: allChanges, kept: allKept };
}

// ---------- Output file names ----------
// Default: <Canvas file name>-Import[-<label>].csv. Each name can be changed by hand in step 3;
// a changed name is kept (for this visit) until reset, even if the label changes.

function todayISO() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function cleanPostfix(text) {
    return String(text).trim().replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-.]+|[-.]+$/g, '');
}

// Make a typed name safe to save: no path or reserved characters, always ending in .csv
function cleanFileName(text) {
    let n = String(text).trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').replace(/^\.+/, '');
    n = n.replace(/\.csv$/i, '').trim();
    return n ? n + '.csv' : '';
}

const customNames = new Map(); // Canvas source file name -> name typed by the user

function defaultOutputName(fileIdx) {
    const post = $('#use-postfix').checked ? cleanPostfix($('#postfix').value) : '';
    return `${baseName(state.canvas[fileIdx].fileName)}-Import${post ? '-' + post : ''}.csv`;
}

// Final names for every Canvas file, made unique if two would be the same
function outputNames() {
    const used = new Set();
    return state.canvas.map((f, i) => {
        let name = customNames.get(f.fileName) || defaultOutputName(i);
        const stem = name.replace(/\.csv$/i, '');
        for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem}-${n}.csv`;
        used.add(name.toLowerCase());
        return name;
    });
}

const outputFileName = (fileIdx) => outputNames()[fileIdx];

function renderOutputNames() {
    $('#postfix').disabled = !$('#use-postfix').checked;
    saveStored(STORE.postfix, { on: $('#use-postfix').checked, text: $('#postfix').value });
    const box = $('#output-names');
    box.hidden = state.canvas.length === 0;
    const names = outputNames();
    // keep focus and cursor in a box the user is typing in
    const active = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.source : null;
    box.replaceChildren(el('p', { class: 'option-label', text: state.canvas.length > 1 ? 'Output files' : 'Output file' }),
        ...state.canvas.map((f, i) => {
            const input = el('input', { type: 'text', class: 'outname', value: names[i], spellcheck: 'false', autocomplete: 'off',
                'aria-label': `Output file name for ${f.fileName}`, 'data-source': f.fileName });
            input.addEventListener('change', () => {
                const cleaned = cleanFileName(input.value);
                if (!cleaned || cleaned === defaultOutputName(i)) customNames.delete(f.fileName);
                else customNames.set(f.fileName, cleaned);
                renderOutputNames();
                if (state.outputs[0]) renderResults();
            });
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
            const reset = customNames.has(f.fileName)
                ? el('button', { type: 'button', class: 'link-btn', text: 'Reset', title: 'Go back to the default name', onclick: () => {
                    customNames.delete(f.fileName); renderOutputNames(); if (state.outputs[0]) renderResults(); } })
                : null;
            return el('div', { class: 'outname-row' },
                el('span', { class: 'muted small outname-src', text: `From ${f.fileName}` }), input, reset);
        }));
    if (active) { const again = box.querySelector(`input[data-source="${CSS.escape(active)}"]`); if (again) again.focus(); }
}
const updateFileNamePreview = renderOutputNames;

{
    const saved = loadStored(STORE.postfix, { on: false, text: '' });
    $('#use-postfix').checked = !!saved.on;
    $('#postfix').value = saved.text || '';
    const onPostfix = () => { renderOutputNames(); if (state.outputs[0]) renderResults(); };
    $('#use-postfix').addEventListener('change', onPostfix);
    $('#postfix').addEventListener('input', onPostfix);
}

function downloadText(text, fileName) {
    const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = el('a', { href: url, download: fileName });
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); URL.revokeObjectURL(url); }, 0);
}

$('#build-btn').addEventListener('click', () => {
    const mapped = state.eta.titles.some((t) => state.mapping[t]);
    if (!mapped) { toast('Choose a Canvas column for at least one assignment first.'); return; }
    state.outputs = [buildOutputs()];
    renderResults();
    const r = state.outputs[0];
    if (r.outputs.length === 1) downloadText(r.outputs[0].text, outputFileName(r.outputs[0].fileIdx));
});

function renderResults() {
    const box = $('#results');
    const r = state.outputs[0];
    if (!r) { box.replaceChildren(); return; }

    const files = el('ul', { class: 'result-files' }, r.outputs.map((o) => el('li', {},
        el('div', { class: 'ftext' },
            el('div', { class: 'fname', text: outputFileName(o.fileIdx) }),
            el('div', { class: 'muted small', text: `${r.outputs.length > 1 ? `From ${o.source} · ` : ''}${o.students} students updated · ${o.changed} grades changed · ${o.columns} columns` })),
        el('button', { type: 'button', class: 'btn primary small', text: 'Download', onclick: () => downloadText(o.text, outputFileName(o.fileIdx)) }))));

    const parts = [
        el('p', { class: 'note ok', text: r.outputs.length === 1
            ? 'Your import file is ready and has been downloaded. Upload it in Canvas under Grades → Import.'
            : `${r.outputs.length} import files are ready, one per Canvas file. Upload each one to its Canvas course.` }),
        files,
    ];
    const flagged = flaggedChanges(r.changes);
    if (r.kept.length) {
        parts.push(el('p', { class: 'note ok', text: `${r.kept.length} higher Canvas grade${r.kept.length === 1 ? ' was' : 's were'} kept, as chosen in “Check for issues”.` }));
    }
    if (flagged.length) {
        parts.push(el('p', { class: 'note warn' },
            `${flagged.length} grade change${flagged.length === 1 ? '' : 's'} flagged for review. `,
            el('button', { type: 'button', class: 'btn ghost small', text: 'Review in “Check for issues”', onclick: () => { selectTab($('#tab-ids')); $('#grades-title').scrollIntoView({ behavior: 'smooth' }); } })));
    }
    if (r.conflicts.length) {
        parts.push(el('div', { class: 'note warn' },
            'These ticked matches were skipped because that Canvas student already matches another Expert TA record by ID:',
            el('ul', { class: 'result-list' }, r.conflicts.map((s) => el('li', { text: describeEta(s) })))));
    }
    if (r.notImported.length) {
        parts.push(el('div', { class: 'note warn' },
            `${r.notImported.length} Expert TA student${r.notImported.length === 1 ? ' was' : 's were'} not found in Canvas and not imported:`,
            el('ul', { class: 'result-list' }, r.notImported.map((s) => el('li', {},
                describeEta(s), ' — ', s.rawId.trim() ? `ID “${s.rawId}”` : 'no ID entered',
                s.duplicate ? ' (ID shared with another student)' : '')))));
    }
    box.replaceChildren(...parts);
}

// ---------- ID check ----------

function getIdPattern() {
    const src = $('#id-pattern').value.trim() || DEFAULT_ID_PATTERN;
    try {
        $('#id-pattern').classList.remove('invalid');
        return new RegExp(src, 'i');
    } catch (e) {
        $('#id-pattern').classList.add('invalid');
        return null;
    }
}

// Each Expert TA student gets a level (ok / warn / bad), a list of problems, and whether the
// student should be asked to correct their ID in Expert TA.
function classifyStudents() {
    const pattern = getIdPattern();
    const hasCanvas = state.canvasPeople.length > 0;
    return state.eta.students.map((s) => {
        const problems = [];
        let level = 'ok';
        let studentFix = false;
        const raise = (to) => { if (to === 'bad' || level === 'ok') level = to; };
        const raw = s.rawId.trim();
        if (s.manual) {
            if (s.manualNone) {
                problems.push('Marked by you as not in Canvas (Students tab)'); raise('warn');
            } else {
                problems.push('Matched by you on the Students tab');
                if (normId(raw) !== s.match.id) { raise('warn'); studentFix = true; problems.push(raw ? 'Expert TA ID differs from Canvas' : 'No ID entered'); }
            }
            if (s.emails.length > 1) problems.push(`${s.emails.length} Expert TA accounts with this ID; best scores combined`);
            return { s, level, problems, studentFix };
        }
        if (!raw && s.matchHow) {
            problems.push(s.matchHow); raise('warn'); studentFix = true;
        } else if (!raw) {
            problems.push(s.suggestion && s.suggestion.person
                ? 'No ID entered; possible match, not used until you confirm it on the Sync grades tab'
                : 'No ID entered'); raise('bad'); studentFix = true;
        } else {
            if (s.duplicate && s.duplicateOwner) { problems.push('Another Expert TA student also entered this ID'); raise('warn'); }
            else if (s.duplicate) { problems.push('Another Expert TA student entered the same ID'); raise('bad'); studentFix = true; }
            if (s.nameConflict) {
                problems.push(`ID belongs to a different Canvas student (${s.nameConflict.name})`); raise('bad'); studentFix = true;
            } else if (s.matchHow) {
                problems.push(s.matchedBy === 'fallback' ? s.matchHow : `${s.matchHow}; matched automatically`); raise('warn'); studentFix = true;
            } else if (hasCanvas && !s.match && !s.duplicate) {
                const typo = s.suggestion && s.suggestion.person && s.suggestion.reasons.some((r) => r.startsWith('ID typo'));
                problems.push(typo ? 'ID mistyped; not matched until you confirm on the Sync grades tab'
                    : s.suggestion && s.suggestion.person ? 'ID not found in Canvas; possible match, not used until you confirm it on the Sync grades tab'
                    : 'ID not found in Canvas');
                raise('bad'); studentFix = true;
            }
            if (!s.matchHow && !s.nameConflict) {
                if (pattern && !pattern.test(normId(raw))) {
                    problems.push(`Doesn't match the expected format`); raise('warn'); studentFix = true;
                } else if (raw !== s.rawId || /\s/.test(raw) || raw !== raw.toUpperCase()) {
                    problems.push('Extra spaces or lower-case letters'); raise('warn'); studentFix = true;
                }
            }
        }
        if (s.emails.length > 1) {
            problems.push(`${s.emails.length} Expert TA accounts with this ID (${s.emails.join(', ')}); best scores combined`);
            raise('warn');
        }
        return { s, level, problems, studentFix };
    });
}

function renderIdCheck() {
    const ready = !!state.eta;
    $('#ids-empty').hidden = ready;
    $('#ids-wrap').hidden = !ready;
    if (!ready) { state.idProblems = 0; updateIssuesBadge(); return; }

    const rows = classifyStudents();
    const bad = rows.filter((r) => r.level === 'bad').length;
    const warn = rows.filter((r) => r.level === 'warn').length;
    const ok = rows.length - bad - warn;
    const hasCanvas = state.canvasPeople.length > 0;

    state.idProblems = bad;
    updateIssuesBadge();

    const chip = (cls, n, label) => el('div', { class: `chip ${cls}` }, el('strong', { text: n }), el('span', { text: label }));
    $('#ids-summary').replaceChildren(
        chip('ok', ok, hasCanvas ? 'matched, no problems' : 'IDs look fine'),
        chip('bad', bad, 'need fixing in Expert TA'),
        chip('warn', warn, 'minor format issues'),
        hasCanvas ? chip('', state.canvasOnly.length, 'Canvas students not in Expert TA') : null);

    const filter = $('#ids-filter').value;
    const canvasOpt = $('#ids-filter').querySelector('option[value="canvas"]');
    canvasOpt.disabled = !hasCanvas;

    const body = $('#ids-body');
    let trs = [];
    if (filter === 'canvas') {
        const suggestedFor = new Map();
        for (const s of state.eta.students) if (s.suggestion && s.suggestion.person) suggestedFor.set(s.suggestion.person, s);
        trs = state.canvasOnly.map((p) => {
            const s = suggestedFor.get(p);
            return el('tr', {},
                el('td', {}, el('span', { class: s ? 'pill warn' : 'pill info', text: s ? 'Wrong ID?' : 'Not in Expert TA' })),
                el('td', {}, p.name, p.section ? el('span', { class: 'sub', text: p.section }) : null),
                el('td', { text: p.login }),
                el('td', { class: 'id', text: p.rawId }),
                el('td', { text: s ? 'Probably registered with a wrong ID' : 'No Expert TA record found' }),
                el('td', { text: s ? `${describeEta(s)} (entered “${s.rawId.trim()}”)` : '' }));
        });
    } else {
        const shown = filter === 'issues' ? rows.filter((r) => r.level !== 'ok') : rows;
        const label = { ok: 'OK', warn: 'Check', bad: 'Fix' };
        trs = shown.map(({ s, level, problems }) => {
            const sug = s.suggestion;
            let sugCell = '';
            if (s.match) sugCell = s.match.name;
            else if (sug && sug.person) sugCell = el('span', {}, sug.person.name, ' ', el('code', { text: sug.person.rawId }), el('span', { class: 'why', text: sug.reasons.join(', ') }));
            else if (sug && sug.ambiguous) sugCell = el('span', { class: 'muted', text: 'No clear match' });
            return el('tr', {},
                el('td', {}, el('span', { class: `pill ${level}`, text: label[level] })),
                el('td', {}, describeEta(s), state.etaFiles.length > 1 ? el('span', { class: 'sub', text: s.files.join(', ') }) : null),
                el('td', { text: s.emails.join(', ') || s.email }),
                el('td', { class: 'id', text: s.rawId === '' ? '—' : `“${s.rawId}”` }),
                el('td', { text: problems.join('; ') || '—' }),
                el('td', {}, sugCell));
        });
    }
    body.replaceChildren(...trs);
    $('#ids-none').hidden = trs.length > 0;
    $('#ids-none').textContent = filter === 'issues' ? 'No problems found. Every Expert TA ID checks out.' : 'Nothing to show here.';
}

function issueRows() {
    const out = [];
    for (const { s, level, problems } of classifyStudents()) {
        if (level === 'ok') continue;
        const p = s.suggestion && s.suggestion.person;
        out.push(['Expert TA', s.lname, s.fname, s.email, s.rawId, problems.join('; '), p ? p.name : '', p ? p.rawId : '']);
    }
    for (const p of state.canvasOnly) {
        const [last, ...first] = p.name.split(',');
        out.push(['Canvas', last.trim(), first.join(',').trim(), p.login, p.rawId, 'Not found in Expert TA', '', '']);
    }
    return out;
}

$('#export-issues').addEventListener('click', () => {
    if (!state.eta) return;
    const rows = [['Source', 'Last name', 'First name', 'Email or login', 'ID entered', 'Problem', 'Likely Canvas student', 'Correct ID'], ...issueRows()];
    downloadText(toCSV(rows), 'Expert TA ID problems.csv');
});

$('#copy-emails').addEventListener('click', async () => {
    if (!state.eta) return;
    // everyone who should correct their ID in Expert TA, including students matched automatically
    const emails = [...new Set(classifyStudents().filter((r) => r.studentFix && r.s.email).map((r) => r.s.email))];
    if (!emails.length) { toast('No students need to correct their ID.'); return; }
    try {
        await navigator.clipboard.writeText(emails.join('; '));
        toast(`Copied ${emails.length} email address${emails.length === 1 ? '' : 'es'}.`);
    } catch (e) {
        window.prompt('Copy these addresses:', emails.join('; '));
    }
});

$('#ids-filter').addEventListener('change', renderIdCheck);

const idPatternInput = $('#id-pattern');
idPatternInput.value = loadStored(STORE.idPattern, DEFAULT_ID_PATTERN);
idPatternInput.addEventListener('input', () => {
    if (getIdPattern()) saveStored(STORE.idPattern, idPatternInput.value.trim() || DEFAULT_ID_PATTERN);
    if (state.eta) renderIdCheck();
});
$('#id-pattern-reset').addEventListener('click', () => {
    idPatternInput.value = DEFAULT_ID_PATTERN;
    saveStored(STORE.idPattern, DEFAULT_ID_PATTERN);
    if (state.eta) renderIdCheck();
});

// ---------- Grade changes to review ----------

const GRADE_FLAG_TEXT = {
    up: 'the Expert TA grade is higher than the current Canvas grade (grade goes up)',
    down: 'the Expert TA grade is lower than the current Canvas grade (grade goes down)',
    either: 'the Expert TA grade differs from an existing Canvas grade',
};

function flaggedChanges(changes) {
    const mode = $('#grade-flag-mode').value;
    return changes.filter((c) => c.oldNum != null && !state.flagIgnore.has(c.assignment) && (
        mode === 'up' ? c.next > c.oldNum : mode === 'down' ? c.next < c.oldNum : c.next !== c.oldNum));
}

const fmtNum = (n) => String(Math.round(n * 100) / 100);
const shortTitle = (t) => t.replace(/\s*\(\d+\)$/, '');

// Checkboxes for the matched Canvas columns, to leave some out of the check
function renderFlagIgnore() {
    const cols = [...new Set(state.eta.titles.map((t) => state.mapping[t]).filter(Boolean))];
    const box = $('#flag-ignore-list');
    box.replaceChildren(...cols.map((c) => {
        const cb = el('input', { type: 'checkbox', checked: state.flagIgnore.has(c) });
        cb.addEventListener('change', () => {
            if (cb.checked) state.flagIgnore.add(c); else state.flagIgnore.delete(c);
            saveStored(STORE.flagIgnore, [...state.flagIgnore]);
            renderGradeFlags();
            if (state.outputs[0]) renderResults();
        });
        return el('label', { class: 'ignore-item' }, cb, shortTitle(c), state.complete.has(c) ? el('span', { class: 'muted', text: ' (complete/incomplete)' }) : null);
    }));
    const n = cols.filter((c) => state.flagIgnore.has(c)).length;
    $('#flag-ignore-count').textContent = n ? `${n} ignored` : 'none ignored';
}

function renderGradeFlags() {
    const ready = !!state.eta && state.canvas.length > 0;
    $('#grades-empty').hidden = ready;
    $('#grades-wrap').hidden = !ready;
    if (!ready) { state.gradeFlags = []; updateIssuesBadge(); return; }

    renderFlagIgnore();
    const built = buildOutputs();
    const flagged = flaggedChanges([...built.changes, ...built.kept])
        .sort((a, b) => a.person.name.localeCompare(b.person.name) || a.col - b.col);
    state.gradeFlags = flagged.filter((c) => !c.kept);
    updateIssuesBadge();

    const people = new Set(flagged.map((c) => c.person)).size;
    const keptN = flagged.filter((c) => c.kept).length;
    $('#grades-summary').textContent = flagged.length
        ? `${flagged.length} grade${flagged.length === 1 ? '' : 's'} for ${people} student${people === 1 ? '' : 's'} where ${GRADE_FLAG_TEXT[$('#grade-flag-mode').value]}${keptN ? ` (${keptN} kept at the Canvas grade)` : ''}. Blank Canvas grades and ignored assignments aren't flagged.`
        : `No grades flagged. Nothing in the import matches this rule (blank Canvas grades and ignored assignments aren't counted).`;
    const lowerable = flagged.filter((c) => c.next < c.oldNum);
    $('#keep-all').hidden = $('#keep-none').hidden = lowerable.length === 0;
    $('#keep-head').hidden = lowerable.length === 0;
    $('#grades-body').replaceChildren(...flagged.map((c) => {
        const diff = c.next - c.oldNum;
        let keepCell = el('td', { class: 'center' });
        if (diff < 0) {
            const cb = el('input', { type: 'checkbox', class: 'keep-box', checked: !!c.kept,
                'aria-label': `Keep the Canvas grade for ${c.person.name}, ${shortTitle(c.assignment)}` });
            cb.addEventListener('change', () => setKeep([c], cb.checked));
            keepCell = el('td', { class: 'center' }, cb);
        }
        return el('tr', { class: c.kept ? 'kept' : null },
            keepCell,
            el('td', {}, c.person.name, c.person.section ? el('span', { class: 'sub', text: c.person.section }) : null),
            el('td', { text: shortTitle(c.assignment) }),
            el('td', { class: 'num', text: c.old.trim() }),
            el('td', { class: 'num', text: fmtNum(c.next) }),
            el('td', { class: 'num' }, c.kept
                ? el('span', { class: 'pill info', text: 'kept' })
                : el('span', { class: `pill ${diff > 0 ? 'ok' : 'bad'}`, text: (diff > 0 ? '+' : '') + fmtNum(diff) })));
    }));
    $('#grades-table').hidden = flagged.length === 0;
    state.lowerable = lowerable;
}

function setKeep(changes, on) {
    for (const c of changes) {
        const k = keepKey(c.person, c.assignment);
        if (on) state.keep.add(k); else state.keep.delete(k);
    }
    saveStored(STORE.keep, [...state.keep]);
    renderGradeFlags();
    if (state.outputs[0]) { state.outputs = [buildOutputs()]; renderResults(); }
}
$('#keep-all').addEventListener('click', () => setKeep(state.lowerable || [], true));
$('#keep-none').addEventListener('click', () => setKeep(state.lowerable || [], false));

$('#grade-flag-mode').value = loadStored(STORE.gradeFlag, 'down');
$('#grade-flag-mode').addEventListener('change', () => {
    saveStored(STORE.gradeFlag, $('#grade-flag-mode').value);
    renderGradeFlags();
    if (state.outputs[0]) renderResults();
});
$('#as-percent').addEventListener('change', renderGradeFlags);
$('#only-mapped').addEventListener('change', renderGradeFlags);

$('#export-grades').addEventListener('click', () => {
    const all = [...(state.gradeFlags || []), ...(state.lowerable || []).filter((c) => c.kept)];
    const rows = [['Student', 'SIS User ID', 'Section', 'Assignment', 'Canvas grade now', 'Grade from Expert TA', 'Change', 'Kept Canvas grade'],
        ...all.map((c) => [c.person.name, c.person.rawId, c.person.section, c.assignment, c.old.trim(), fmtNum(c.next), fmtNum(c.next - c.oldNum), c.kept ? 'yes' : ''])];
    downloadText(toCSV(rows), `ETA-Canvas-Grade-Changes-${todayISO()}.csv`);
});

function updateIssuesBadge() {
    const n = (state.idProblems || 0) + (state.gradeFlags ? state.gradeFlags.length : 0);
    const badge = $('#ids-badge');
    badge.hidden = n === 0;
    badge.textContent = n;
}

// ---------- Students tab: roster and matches ----------

// The Canvas student an Expert TA record writes to: its match, or a suggestion ticked on the Sync tab
function effectiveMatch(s) {
    if (s.match) return s.match;
    if (state.accepted.has(s.key) && s.suggestion && s.suggestion.person) return s.suggestion.person;
    return null;
}

// "PHYS.1335 - General Physics … and PHYS.1335.005" -> "005"
function sectionNumbers(section) {
    const nums = [...String(section).matchAll(/\.(\d{3})\b/g)].map((m) => m[1]);
    return nums.length ? [...new Set(nums)].join(', ') : section;
}

function netIdOf(email) {
    const e = String(email || '').toLowerCase().trim();
    return /@txstate\.edu$/.test(e) ? e.split('@')[0] : '';
}

// Short status for an Expert TA record: [pill class, label, detail]
function matchStatus(s) {
    if (s.manualNone) return ['info', 'Not matched (you)', 'Marked by you as not in Canvas'];
    if (s.matchedBy === 'manual') return ['info', 'Set by you', 'Matched by you'];
    if (s.match && !s.matchHow) return ['ok', 'ID', s.duplicateOwner ? 'Same ID as another Expert TA student; name matches Canvas' : 'Matched by ID'];
    if (s.match) return ['ok', 'Auto', s.matchHow];
    if (effectiveMatch(s)) return ['ok', 'Confirmed', 'Suggestion ticked on the Sync grades tab'];
    if (s.suggestion && s.suggestion.person) return ['warn', 'Suggested', 'Not used until confirmed'];
    return ['bad', 'Not matched', s.duplicate ? 'Another Expert TA student entered the same ID' : s.nameConflict ? 'ID belongs to a different Canvas student' : 'No Canvas match found'];
}

function setOverride(keys, personId) {
    for (const k of [].concat(keys)) {
        if (personId === undefined) state.overrides.delete(k);
        else state.overrides.set(k, personId);
        state.accepted.delete(k);
    }
    saveStored(STORE.overrides, Object.fromEntries(state.overrides));
    refreshAfterMatchChange();
}

function refreshAfterMatchChange() {
    computeMatches();
    renderSuggestions();
    renderIdCheck();
    renderGradeFlags();
    renderStudents();
    if (state.outputs[0]) { state.outputs = [buildOutputs()]; renderResults(); }
}

const sortByName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });
const etaLabel = (s) => `${describeEta(s)} — ${s.rawId.trim() ? s.rawId.trim() : 'no ID'}${s.email ? ' · ' + s.email : ''}`;
const canvasLabel = (p) => `${p.name} — ${p.rawId}${p.section ? ' · ' + sectionNumbers(p.section) : ''}`;

// A select that only builds its long option list when first opened, so a big roster stays fast
function lazySelect(current, emptyLabel, buildOptions, onChange, ariaLabel) {
    const select = el('select', { class: 'roster-select', 'aria-label': ariaLabel });
    select.append(el('option', { value: '', text: emptyLabel }));
    if (current) select.append(el('option', { value: current.value, text: current.text, selected: true }));
    let filled = false;
    const fill = () => {
        if (filled) return;
        filled = true;
        const keep = select.value;
        select.replaceChildren(el('option', { value: '', text: emptyLabel }), ...buildOptions());
        select.value = keep;
    };
    select.addEventListener('mousedown', fill);
    select.addEventListener('focus', fill);
    select.addEventListener('keydown', fill);
    select.addEventListener('change', () => onChange(select.value));
    return select;
}

function rosterRows() {
    const view = document.querySelector('input[name="roster-view"]:checked').value;
    const students = state.eta ? state.eta.students : [];
    const people = state.canvasPeople;
    const rows = [];
    if (view === 'eta') {
        for (const s of students) {
            const p = effectiveMatch(s);
            const [cls, label, detail] = matchStatus(s);
            rows.push({
                kind: 'eta', s, p, cls, label, detail,
                name: describeEta(s), nameSub: p && normText(p.name) !== normText(describeEta(s)) ? `Canvas: ${p.name}` : '',
                aNum: p ? p.rawId : s.rawId.trim(), aSub: p && normId(s.rawId) !== p.id ? (s.rawId.trim() ? `entered “${s.rawId.trim()}”` : 'no ID entered') : '',
                netId: p ? p.login.split('@')[0] : netIdOf(s.email),
                email: s.email, emailSub: p && p.login && p.login.toLowerCase() !== s.email.toLowerCase() ? `Canvas: ${p.login}` : '',
                section: p ? sectionNumbers(p.section) : '', sectionFull: p ? p.section : '',
                unmatched: !p, changed: s.manual,
            });
        }
    } else {
        const linked = new Map();
        for (const s of students) { const p = effectiveMatch(s); if (p) linked.set(p, (linked.get(p) || []).concat(s)); }
        for (const p of people) {
            const recs = linked.get(p) || [];
            const first = recs[0];
            const [cls, label, detail] = first ? matchStatus(first) : ['bad', 'No Expert TA record', 'Not found in Expert TA'];
            rows.push({
                kind: 'canvas', p, recs, cls, label, detail,
                name: p.name, nameSub: first && normText(describeEta(first)) !== normText(p.name) ? `Expert TA: ${describeEta(first)}` : '',
                aNum: p.rawId, aSub: first && normId(first.rawId) !== p.id ? (first.rawId.trim() ? `Expert TA: “${first.rawId.trim()}”` : 'Expert TA: no ID') : '',
                netId: p.login.split('@')[0], email: p.login,
                emailSub: first && first.email && first.email.toLowerCase() !== p.login.toLowerCase() ? `Expert TA: ${first.email}` : '',
                section: sectionNumbers(p.section), sectionFull: p.section,
                unmatched: !first, changed: recs.some((s) => s.manual),
            });
        }
    }
    rows.sort((a, b) => sortByName(a.name, b.name));
    return { view, rows };
}

function renderStudents() {
    const ready = !!state.eta && state.canvasPeople.length > 0;
    $('#roster-empty').hidden = ready;
    $('#roster-wrap').hidden = !ready;
    const nOver = state.overrides.size;
    $('#roster-reset').disabled = nOver === 0;
    $('#roster-reset').textContent = nOver ? `Undo my changes (${nOver})` : 'Undo my changes';
    if (!ready) return;

    const { view, rows } = rosterRows();
    const filter = $('#roster-filter').value;
    const q = normText($('#roster-search').value);
    const shown = rows.filter((r) => {
        if (filter === 'matched' && r.unmatched) return false;
        if (filter === 'unmatched' && !r.unmatched) return false;
        if (filter === 'changed' && !r.changed) return false;
        if (filter === 'review' && !(r.unmatched || r.cls !== 'ok')) return false;
        if (q) {
            const hay = normText([r.name, r.nameSub, r.aNum, r.aSub, r.netId, r.email, r.emailSub, r.section, r.sectionFull].join(' '));
            if (!hay.includes(q)) return false;
        }
        return true;
    });

    const matched = rows.filter((r) => !r.unmatched).length;
    $('#roster-count').textContent = `${view === 'eta' ? 'Expert TA' : 'Canvas'} roster: ${rows.length} students, ${matched} matched, ${rows.length - matched} not matched` +
        (shown.length !== rows.length ? ` · showing ${shown.length}` : '');
    $('#roster-match-head').textContent = view === 'eta' ? 'Canvas student' : 'Expert TA record';

    const canvasOptions = () => [...state.canvasPeople].sort((a, b) => sortByName(a.name, b.name))
        .map((p) => el('option', { value: p.id, text: canvasLabel(p) }));
    const etaOptions = () => [...state.eta.students].sort((a, b) => sortByName(describeEta(a), describeEta(b)))
        .map((s) => el('option', { value: s.key, text: etaLabel(s) }));

    const sub = (t, title) => (t ? el('span', { class: 'sub', text: t, title }) : null);
    $('#roster-body').replaceChildren(...shown.map((r) => {
        let matchCell;
        if (r.kind === 'eta') {
            const { s, p } = r;
            const select = lazySelect(p ? { value: p.id, text: canvasLabel(p) } : null, '— Not matched —', canvasOptions,
                (v) => setOverride(s.key, v === '' ? null : v), `Canvas student for ${describeEta(s)}`);
            const extra = [];
            if (!p && s.suggestion && s.suggestion.person) {
                const sp = s.suggestion.person;
                extra.push(el('span', { class: 'sub' }, `Suggested: ${sp.name} (${s.suggestion.reasons.join(', ')}) `,
                    el('button', { type: 'button', class: 'btn ghost tiny inline', text: 'Use', onclick: () => setOverride(s.key, sp.id) })));
            }
            if (s.manual) extra.push(el('button', { type: 'button', class: 'link-btn', text: 'Undo', title: 'Go back to the automatic match', onclick: () => setOverride(s.key, undefined) }));
            matchCell = el('td', { class: 'match-cell' }, select, extra);
        } else {
            const { p, recs } = r;
            const first = recs[0];
            const select = lazySelect(first ? { value: first.key, text: etaLabel(first) } : null, '— No Expert TA record —', etaOptions,
                (v) => {
                    if (v === '') setOverride(recs.map((x) => x.key), null);
                    else setOverride(v, p.id);
                }, `Expert TA record for ${p.name}`);
            const extra = recs.slice(1).map((x) => el('span', { class: 'sub' }, `Also: ${etaLabel(x)} `,
                el('button', { type: 'button', class: 'link-btn', text: 'Unlink', onclick: () => setOverride(x.key, null) })));
            if (recs.some((x) => x.manual)) extra.push(el('button', { type: 'button', class: 'link-btn', text: 'Undo', title: 'Go back to the automatic match', onclick: () => setOverride(recs.filter((x) => x.manual).map((x) => x.key), undefined) }));
            matchCell = el('td', { class: 'match-cell' }, select, extra);
        }
        return el('tr', { class: r.changed ? 'changed' : null },
            el('td', {}, el('span', { class: `pill ${r.cls}`, text: r.label, title: r.detail })),
            el('td', {}, r.name, sub(r.nameSub)),
            el('td', { class: 'id' }, r.aNum || '—', sub(r.aSub)),
            el('td', { class: 'id', text: r.netId || '—' }),
            el('td', { class: 'email' }, r.email || '—', sub(r.emailSub)),
            el('td', { title: r.sectionFull, text: r.section || '—' }),
            matchCell);
    }));
    $('#roster-none').hidden = shown.length > 0;
}

for (const r of document.querySelectorAll('input[name="roster-view"]')) {
    r.checked = r.value === loadStored(STORE.rosterView, 'eta');
    r.addEventListener('change', () => { saveStored(STORE.rosterView, r.value); renderStudents(); });
}
$('#roster-filter').addEventListener('change', renderStudents);
$('#roster-search').addEventListener('input', renderStudents);
$('#roster-reset').addEventListener('click', () => {
    if (!state.overrides.size) return;
    if (!window.confirm(`Undo the ${state.overrides.size} match${state.overrides.size === 1 ? '' : 'es'} you set by hand and go back to automatic matching?`)) return;
    state.overrides.clear();
    saveStored(STORE.overrides, {});
    refreshAfterMatchChange();
});
$('#roster-export').addEventListener('click', () => {
    if (!state.eta) return;
    const rows = [['Match', 'Canvas name', 'A#', 'NetID', 'Canvas email', 'Section', 'Expert TA name', 'Expert TA ID entered', 'Expert TA email']];
    const seen = new Set();
    for (const s of state.eta.students) {
        const p = effectiveMatch(s);
        if (p) seen.add(p);
        rows.push([matchStatus(s)[1], p ? p.name : '', p ? p.rawId : '', p ? p.login.split('@')[0] : netIdOf(s.email), p ? p.login : '',
            p ? sectionNumbers(p.section) : '', describeEta(s), s.rawId.trim(), s.email]);
    }
    for (const p of state.canvasPeople) {
        if (!seen.has(p)) rows.push(['No Expert TA record', p.name, p.rawId, p.login.split('@')[0], p.login, sectionNumbers(p.section), '', '', '']);
    }
    downloadText(toCSV(rows), `ETA-Canvas-Students-${todayISO()}.csv`);
});

// ---------- Misc UI ----------

$('#clear-mapping').addEventListener('click', () => {
    if (!state.eta) return;
    const saved = loadStored(STORE.mapping, {});
    for (const t of state.eta.titles) { state.mapping[t] = ''; saved[t] = ''; }
    saveStored(STORE.mapping, saved);
    renderMapping();
});

let toastTimer;
function toast(text) {
    const t = $('#toast');
    t.textContent = text;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

// Tabs
const tabs = [$('#tab-sync'), $('#tab-students'), $('#tab-ids')];
function selectTab(tab) {
    for (const t of tabs) {
        const on = t === tab;
        t.setAttribute('aria-selected', on);
        t.tabIndex = on ? 0 : -1;
        document.getElementById(t.getAttribute('aria-controls')).hidden = !on;
    }
}
tabs.forEach((t, i) => {
    t.addEventListener('click', () => selectTab(t));
    t.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
        selectTab(next);
        next.focus();
    });
});

// File inputs and drag-and-drop
for (const zone of document.querySelectorAll('.dropzone')) {
    const kind = zone.dataset.kind;
    const input = zone.querySelector('input[type="file"]');
    input.addEventListener('change', () => { addFiles(kind, input.files); input.value = ''; });
    zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('dragover'); });
    zone.addEventListener('dragleave', (e) => { if (!zone.contains(e.relatedTarget)) zone.classList.remove('dragover'); });
    zone.addEventListener('drop', (e) => {
        e.preventDefault();
        zone.classList.remove('dragover');
        addFiles(kind, e.dataTransfer.files);
    });
}
// Don't let a file dropped beside a zone open in the browser tab
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

reloadAll();
