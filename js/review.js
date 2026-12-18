/* =====================================================================
   Change review. Compares the resume as uploaded (the tailor baseline)
   with the version written for a posting, and splits the difference into
   units the user can keep or undo one at a time: the headline, the
   summary, each position, each project, the skills, and any other section
   that changed.

   The AI's own "changes" list is prose and cannot be undone piece by
   piece, so the units are worked out here from the two resumes
   themselves. That also makes the review honest: it shows what actually
   changed, not what the model says it changed.
   Exposes window.Review
   ===================================================================== */
(function () {
  'use strict';
  const clean = s => String(s == null ? '' : s).trim();
  const clone = o => JSON.parse(JSON.stringify(o));
  const strip = o => { const c = clone(o); delete c.id; return c; };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const lines = arr => (Array.isArray(arr) ? arr : String(arr || '').split('\n')).map(clean).filter(Boolean);

  // Sections compared as a whole (no stable one-to-one item match).
  const WHOLE = ['skills', 'education', 'certifications', 'awards', 'languages', 'custom'];
  const SECTION_LABEL = { experience: 'Experience', projects: 'Projects', skills: 'Skills', education: 'Education', certifications: 'Certifications', awards: 'Awards', languages: 'Languages', custom: 'Other sections' };

  /* Lines that describe an entry, for showing what changed in it. */
  function entryLines(kind, e) {
    if (!e) return [];
    if (kind === 'experience') {
      const dates = [clean(e.start), e.current ? 'Present' : clean(e.end)].filter(Boolean).join(' – ');
      return [dates ? 'Dates: ' + dates : ''].concat(lines(e.bullets)).filter(Boolean);
    }
    if (kind === 'projects') return [clean(e.tech) ? 'Technologies: ' + clean(e.tech) : ''].concat(lines(e.bullets)).filter(Boolean);
    return [];
  }
  function sectionLines(kind, arr) {
    arr = arr || [];
    if (kind === 'skills') return arr.map(s => (clean(s.category) ? clean(s.category) + ': ' : '') + clean(s.items)).filter(x => x.replace(/:\s*$/, ''));
    if (kind === 'custom') return arr.flatMap(c => [clean(c.title)].concat((c.items || []).flatMap(i => [clean(i.heading), clean(i.subheading)].concat(lines(i.bullets))))).filter(Boolean);
    return arr.map(o => Object.keys(o).filter(k => k !== 'id' && typeof o[k] === 'string').map(k => clean(o[k])).filter(Boolean).join(' · ')).filter(Boolean);
  }
  function entryTitle(kind, e) {
    if (kind === 'experience') return [clean(e.role), clean(e.company)].filter(Boolean).join(' · ') || 'Position';
    return clean(e.name) || 'Project';
  }

  /* The units that differ between base and after. Ids are stable for a
     given pair, so decisions can be stored against them. */
  function diff(base, after) {
    if (!base || !after) return [];
    const units = [];
    const add = u => {
      const removed = u.before.filter(x => !u.after.includes(x)), added = u.after.filter(x => !u.before.includes(x));
      // Same lines in a new order: say so, or the card would look empty.
      const reordered = !removed.length && !added.length && !same(u.before, u.after) && u.before.length === u.after.length;
      units.push(Object.assign({ removed, added, reordered }, u));
    };

    if (clean(base.personal.title) !== clean(after.personal.title)) {
      add({ id: 'title', section: 'Headline', title: 'Headline', before: [clean(base.personal.title)].filter(Boolean), after: [clean(after.personal.title)].filter(Boolean) });
    }
    if (clean(base.summary) !== clean(after.summary)) {
      add({ id: 'summary', section: 'Summary', title: 'Professional summary', before: [clean(base.summary)].filter(Boolean), after: [clean(after.summary)].filter(Boolean) });
    }
    ['experience', 'projects'].forEach(kind => {
      const b = base[kind] || [], a = after[kind] || [];
      if (b.length === a.length) {
        a.forEach((e, i) => {
          if (same(strip(b[i]), strip(e))) return;
          add({ id: `${kind}:${i}`, section: SECTION_LABEL[kind], title: entryTitle(kind, e), before: entryLines(kind, b[i]), after: entryLines(kind, e) });
        });
      } else if (!same(b.map(strip), a.map(strip))) {
        add({ id: kind, section: SECTION_LABEL[kind], title: SECTION_LABEL[kind], before: b.flatMap(e => entryLines(kind, e)), after: a.flatMap(e => entryLines(kind, e)) });
      }
    });
    WHOLE.forEach(kind => {
      const b = (base[kind] || []).map(strip), a = (after[kind] || []).map(strip);
      if (same(b, a)) return;
      add({ id: kind, section: SECTION_LABEL[kind], title: SECTION_LABEL[kind], before: sectionLines(kind, base[kind]), after: sectionLines(kind, after[kind]) });
    });
    if (!same(base.sectionOrder, after.sectionOrder)) {
      const name = k => (after.sectionTitles && after.sectionTitles[k]) || k;
      add({ id: 'sectionOrder', section: 'Layout', title: 'Section order', before: [(base.sectionOrder || []).map(name).join(' → ')], after: [(after.sectionOrder || []).map(name).join(' → ')] });
    }
    return units;
  }

  /* Write one unit's value from `from` (the baseline or the rewrite) into
     the live resume. */
  function apply(state, unit, from) {
    const id = unit.id;
    if (id === 'title') { state.personal.title = from.personal.title; return; }
    if (id === 'summary') { state.summary = from.summary; return; }
    if (id === 'sectionOrder') { state.sectionOrder = clone(from.sectionOrder); return; }
    const m = /^(experience|projects):(\d+)$/.exec(id);
    if (m) {
      const kind = m[1], i = Number(m[2]);
      if (state[kind][i] && from[kind][i]) state[kind][i] = Object.assign(clone(from[kind][i]), { id: state[kind][i].id });
      return;
    }
    if (from[id] !== undefined) state[id] = clone(from[id]);
  }

  /* The part of a resume one unit covers, comparable across copies. */
  function slice(state, id) {
    if (!state) return null;
    if (id === 'title') return clean(state.personal && state.personal.title);
    if (id === 'summary') return clean(state.summary);
    if (id === 'sectionOrder') return state.sectionOrder || [];
    const m = /^(experience|projects):(\d+)$/.exec(id);
    if (m) { const e = (state[m[1]] || [])[Number(m[2])]; return e ? strip(e) : null; }
    return (state[id] || []).map(strip);
  }

  /* Which side the live resume holds for a unit: 'after' (the rewrite),
     'before' (the original) or '' when the user has since edited it by hand.
     Read from the resume itself, so Ctrl+Z and Ctrl+Y can never leave a
     card saying one thing while the page shows another. */
  function status(state, unit, base, after) {
    const now = JSON.stringify(slice(state, unit.id));
    if (now === JSON.stringify(slice(after, unit.id))) return 'after';
    if (now === JSON.stringify(slice(base, unit.id))) return 'before';
    return '';
  }

  /* Text that is new in the kept units, for highlighting in the preview. */
  function addedText(units, decisions) {
    const out = new Set();
    units.forEach(u => {
      if ((decisions && decisions[u.id]) === 'before') return;
      if (u.id === 'sectionOrder') return;
      u.added.forEach(t => out.add(t.replace(/^(Dates|Technologies): /, '').replace(/\s+/g, ' ').trim().toLowerCase()));
    });
    return out;
  }

  window.Review = { diff, apply, addedText, status };
})();
