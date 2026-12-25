// Pharma AI: RxNorm (suna) -> openFDA (label) -> NDC (strength/form) -> RxClass (class)
const RX = 'https://rxnav.nlm.nih.gov/REST';
const FDA = 'https://api.fda.gov/drug';
// Sunayen duniya -> sunayen Amurka (sunaye kawai, ba bayanan magani ba)
const ALIAS = { paracetamol: 'acetaminophen', salbutamol: 'albuterol', adrenaline: 'epinephrine', noradrenaline: 'norepinephrine', frusemide: 'furosemide', glibenclamide: 'glyburide', lignocaine: 'lidocaine', pethidine: 'meperidine', chlorphenamine: 'chlorpheniramine', aciclovir: 'acyclovir', ciclosporin: 'cyclosporine', rifampicin: 'rifampin', 'clavulanic acid': 'clavulanate' };
const SALTS = /\s(hydrochloride|hcl|potassium|sodium|sulfate|trihydrate|monohydrate|anhydrous|maleate|besylate|mesylate|tartrate|succinate|citrate|phosphate|acetate|fumarate|calcium|magnesium|dihydrate|hyclate)\b/g;

const base = s => { const n = s.toLowerCase().trim().replace(SALTS, '').trim(); return ALIAS[n] || n; };
const key = list => [...new Set(list.map(base))].sort().join('+');

async function get(url) {
  const r = await fetch(url);
  if (r.status === 404) return null;           // openFDA: babu sakamako
  if (!r.ok) throw new Error(`Source error ${r.status}`);
  return r.json();
}

// Gano ingredients daga generic ko brand name
async function resolve(name) {
  const id = (await get(`${RX}/rxcui.json?name=${encodeURIComponent(name)}&search=2`))?.idGroup?.rxnormId?.[0];
  if (!id) return null;
  const groups = (await get(`${RX}/rxcui/${id}/related.json?tty=IN`))?.relatedGroup?.conceptGroup || [];
  const ins = groups.flatMap(g => g.conceptProperties || []);
  return ins.length ? ins : [{ rxcui: id, name }];
}

const labelIngredients = l => l.openfda?.substance_name ||
  (l.openfda?.generic_name?.[0] || '').split(/,|\sand\s|;|\//i).filter(s => s.trim());

function score(l, wantsER) {
  const o = l.openfda || {};
  let s = 0;
  if (o.product_type?.[0] === 'HUMAN PRESCRIPTION DRUG') s += 5;
  for (const f of ['mechanism_of_action', 'dosage_and_administration', 'contraindications', 'pediatric_use', 'drug_interactions', 'adverse_reactions'])
    if (l[f]) s += 2;
  const er = /extended|\bER\b|\bXR\b/i.test(`${o.generic_name} ${o.brand_name} ${l.spl_product_data_elements}`.slice(0, 300));
  if (er !== wantsER) s -= 6;
  return s;
}

// Raba dosage section bisa subsections (2.1, 2.2 ...)
function dosing(text) {
  const parts = text.split(/(?=\b2\.\d{1,2}\s+[A-Z])/).filter(p => /^2\.\d/.test(p) && p.length > 40);
  const pick = re => parts.filter(p => re.test(p.slice(0, 120)));
  return { adult: pick(/adult/i).join('\n\n'), child: pick(/pa?ediatric|children/i).join('\n\n') };
}

module.exports = async function handler(req, res) {
  try {
    let q = String(req.query.name || '').trim().toLowerCase().slice(0, 100);
    const wantsER = /\b(er|xr|extended.release)\b/.test(q);
    q = q.replace(/\b(er|xr|extended.release)\b|\b\d+(\.\d+)?\s?(mg|g|ml|mcg)\b|\b(tablets?|capsules?|syrup|suspension|injection)\b/g, '').trim();
    if (!q) return res.status(400).json({ error: 'Enter a medicine name.' });

    const found = [];
    for (const part of q.split(/\s*(?:\+|\/|&|\band\b)\s*/).filter(Boolean)) {
      const name = ALIAS[part] || part;
      const ins = await resolve(name);
      if (!ins) {
        const sug = await get(`${RX}/spellingsuggestions.json?name=${encodeURIComponent(name)}`);
        return res.status(404).json({ error: `"${part}" was not recognised.`, suggestions: sug?.suggestionGroup?.suggestionList?.suggestion?.slice(0, 5) || [] });
      }
      found.push(...ins);
    }
    const wanted = key(found.map(i => i.name));

    const search = wanted.split('+').map(n => `openfda.generic_name:"${n}"`).join(' AND ');
    const data = await get(`${FDA}/label.json?search=${encodeURIComponent(search)}&limit=200`);
    // Ainihin gyaran: ingredients dole su yi daidai, ba ƙari ba ragi
    const matches = (data?.results || []).filter(l => key(labelIngredients(l)) === wanted);
    if (!matches.length) return res.status(404).json({ error: `No FDA label exactly matches: ${wanted}. (Some medicines sold in Nigeria are not in FDA data.)` });
    const label = matches.sort((a, b) => score(b, wantsER) - score(a, wantsER))[0];
    const o = label.openfda || {};

    // Strength da dosage form daga NDC na wannan label ɗin
    let products = [];
    if (o.product_ndc?.length) {
      const s = o.product_ndc.slice(0, 10).map(c => `product_ndc:"${c}"`).join(' OR ');
      products = (await get(`${FDA}/ndc.json?search=${encodeURIComponent(s)}&limit=20`).catch(() => null))?.results || [];
    }
    const uniq = a => [...new Set(a.filter(Boolean))];
    // Duk strengths da forms na magungunan da ingredients ɗinsu suka yi daidai
    const q2 = wanted.split('+').map(n => `generic_name:"${n}"`).join(' AND ');
    const all = (await get(`${FDA}/ndc.json?search=${encodeURIComponent(q2)}&limit=1000`).catch(() => null))?.results || [];
    const forms = {};
    for (const p of all) {
      const ai = p.active_ingredients || [];
      if (p.finished === false || !p.dosage_form || key(ai.map(x => x.name)) !== wanted) continue;
      const strength = ai.map(x => String(x.strength || '').replace(/\/1$/, '')).join(' + ');
      (forms[p.dosage_form] ||= new Set()).add(strength);
    }
    const allForms = Object.entries(forms).map(([f, set]) => `${f}: ${[...set].sort((x, y) => parseFloat(x) - parseFloat(y)).join(', ')}`).join(' | ');
    let classes = uniq([...(o.pharm_class_epc || []), ...products.flatMap(p => p.pharm_class || []).filter(c => c.includes('[EPC]'))]);
    if (!classes.length) {
      for (const i of found) {
        const c = await get(`${RX}/rxclass/class/byRxcui.json?rxcui=${i.rxcui}&relaSource=ATC`).catch(() => null);
        classes.push(...(c?.rxclassDrugInfoList?.rxclassDrugInfo || []).map(x => x.rxclassMinConceptItem.className));
      }
      classes = uniq(classes);
    }

    const t = (...fields) => { for (const f of fields) if (label[f]) return label[f].join('\n\n'); return ''; };
    const dose = t('dosage_and_administration');
    const d = dosing(dose);
    res.status(200).json({
      title: uniq(found.map(i => i.name)).join(' + '),
      facts: {
        'Generic name': o.generic_name?.join(', '),
        'Brand name (this label)': o.brand_name?.join(', '),
        'Active ingredients': wanted.split('+').join(', '),
        'Drug class': classes.join(', '),
        'Strength': uniq(products.flatMap(p => [(p.active_ingredients || []).map(a => `${a.name} ${a.strength.replace(/\/1$/, '')}`).join(' + ')])).join('; '),
        'Dosage form': uniq(products.map(p => p.dosage_form)).join(', '),
        'All strengths and forms (FDA listings)': allForms,
        'Route': o.route?.join(', ')
      },
      sections: {
        'Adult dose': d.adult,
        'Pediatric dose': d.child,
        'Full dosage section': dose,
        'Pediatric use': t('pediatric_use'),
        'Indications': t('indications_and_usage', 'purpose'),
        'Contraindications': t('contraindications', 'do_not_use'),
        'Mechanism of action': t('mechanism_of_action', 'clinical_pharmacology'),
        'Boxed warning': t('boxed_warning'),
        'Warnings and precautions': t('warnings_and_cautions', 'warnings', 'precautions'),
        'Side effects': t('adverse_reactions', 'stop_use'),
        'Drug interactions': t('drug_interactions', 'ask_doctor_or_pharmacist')
      },
      sources: [
        { name: 'DailyMed label', url: `https://dailymed.nlm.nih.gov/dailymed/drugInfo.cfm?setid=${label.set_id}` },
        { name: 'openFDA', url: `https://api.fda.gov/drug/label.json?search=set_id:%22${label.set_id}%22` }
      ],
      updated: label.effective_time
    });
  } catch (e) {
    res.status(502).json({ error: 'Could not get data from the source. Please try again.', detail: e.message });
  }
};
// === Cire maimaitawa ===
const originalHandler = module.exports;

function dropSummary(text, n) {
  const start = text.search(new RegExp(`\\b${n}\\.1\\s+[A-Z]`));
  if (start < 1) return text;
  const hasSummary = new RegExp(`\\(\\s*${n}\\.\\d`).test(text.slice(0, start));
  return hasSummary ? text.slice(start) : text;
}

function clean(s) {
  let full = dropSummary(s['Full dosage section'] || '', 2);
  const shown = [s['Adult dose'], s['Pediatric dose']].join('\n\n').split('\n\n').filter(Boolean);
  if (shown.length && full) {
    for (const part of shown) full = full.replace(part, '');
    full = full.trim();
    if (full) s['Full dosage section'] = '(Adult/paediatric dosing: see the dose boxes.)\n\n' + full;
    else delete s['Full dosage section'];
  }
  if (s['Warnings and precautions'])
    s['Warnings and precautions'] = dropSummary(s['Warnings and precautions'], 5);

  const box = s['Boxed warning'] || '';
  const see = box.search(/see full prescribing information for complete boxed warning/i);
  const cut = see > 0 ? box.lastIndexOf('WARNING:', see) : -1;
  if (cut > 0) s['Boxed warning'] = box.slice(0, cut).trim();
}

module.exports = async (req, res) => {
  const send = res.json.bind(res);
  res.json = body => {
    if (body && body.sections) clean(body.sections);
    return send(body);
  };
  return originalHandler(req, res);
};
