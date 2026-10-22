// Compares every catalog entry in packages/studio/src/models.js with fal's live
// OpenAPI schema: fields exist, required inputs are sent, and the enum values the
// studio offers are ones fal accepts. Network only; no key needed, nothing is spent.
//   node scripts/check-catalog.mjs
import { gatewayModels } from '../packages/studio/src/models.js';
const SIZES = { '1:1': 'square_hd', '4:3': 'landscape_4_3', '3:4': 'portrait_4_3', '16:9': 'landscape_16_9', '9:16': 'portrait_16_9' };
const res = (s, schemas) => (s && s.$ref ? schemas[s.$ref.split('/').pop()] : s);
let problems = 0;
for (const m of Object.values(gatewayModels)) {
  const url = `https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=${encodeURIComponent(m.fal.id)}`;
  const d = await (await fetch(url)).json();
  const schemas = d.components.schemas;
  const post = d.paths[`/${m.fal.id}`]?.post;
  const inp = res(post?.requestBody?.content?.['application/json']?.schema, schemas);
  if (!inp) { console.log(`✗ ${m.id}: no schema for ${m.fal.id}`); problems++; continue; }
  const props = inp.properties || {};
  const errs = [];
  for (const f of m.fal.fields) if (!props[f]) errs.push(`field ${f} not in fal schema`);
  for (const r of inp.required || []) if (!m.fal.fields.includes(r)) errs.push(`required ${r} never sent`);
  const enumOf = (p) => p?.enum || (p?.anyOf || []).map((a) => res(a, schemas)).find((a) => a?.enum)?.enum;
  for (const [key, schema] of Object.entries(m.inputs || {})) {
    if (!schema.enum) continue;
    let falKey = m.fal.rename?.[key] ?? key, values = schema.enum;
    if (key === 'aspect_ratio' && m.fal.size === 'image_size') { falKey = 'image_size'; values = values.map((v) => SIZES[v]); }
    if (key === 'duration' && m.fal.duration === 'string') values = values.map(String);
    if (key === 'resolution' && m.fal.upper) values = values.map((v) => v.toUpperCase());
    const allowed = enumOf(props[falKey]);
    if (allowed) for (const v of values) if (!allowed.includes(v)) errs.push(`${falKey}=${v} not allowed (${allowed.join(',')})`);
    const p = props[falKey];
    if (!allowed && p && (p.minimum !== undefined || p.maximum !== undefined)) for (const v of values) if (v < p.minimum || v > p.maximum) errs.push(`${falKey}=${v} outside ${p.minimum}-${p.maximum}`);
  }
  for (const [key, schema] of Object.entries(m.inputs || {})) {
    const p = props[key];
    if (p && schema.minValue !== undefined && p.minimum !== undefined && schema.minValue < p.minimum) errs.push(`${key} min ${schema.minValue} < ${p.minimum}`);
    if (p && schema.maxValue !== undefined && p.maximum !== undefined && schema.maxValue > p.maximum) errs.push(`${key} max ${schema.maxValue} > ${p.maximum}`);
  }
  if (errs.length) { problems++; console.log(`✗ ${m.id} (${m.fal.id})\n   - ${errs.join('\n   - ')}`); }
  else console.log(`✓ ${m.id}`);
}
console.log(problems ? `${problems} model(s) with problems` : 'all models match fal schemas');
if (problems) process.exitCode = 1;
