import { CC0, MATERIALS_URL } from './sources.js';

const LINEAR = 'srgb-linear';
const collator = new Intl.Collator('en', { sensitivity: 'base' });

export function keywords(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\baluminium\b/g, 'aluminum')
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

const normalized = (value) => keywords(value).join(' ');
const byName = (a, b) => collator.compare(a.name, b.name);
const linearEntries = (entries) => entries.filter(({ colorSpace }) => colorSpace === LINEAR);

export function linearRgb(entries) {
  return entries?.find(({ colorSpace }) => colorSpace === LINEAR)?.color;
}

function rankMaterials(materials, query) {
  const terms = [...new Set(keywords(query))];
  const exactQuery = normalized(query);
  return materials.map((material) => {
    const nameWords = keywords(material.name);
    const fields = keywords([
      ...(material.tags ?? []), ...(material.category ?? []), material.group, material.description,
    ].join(' '));
    const matches = (words, term) =>
      words.some((word) => word === term || (term.length >= 3 && word.startsWith(term)));
    const nameHits = terms.filter((term) => matches(nameWords, term)).length;
    const totalHits = terms.filter((term) => matches(nameWords, term) || matches(fields, term)).length;
    return { material, nameHits, totalHits, exact: nameWords.join(' ') === exactQuery };
  })
    .filter(({ totalHits }) => !query || totalHits)
    .sort((a, b) => Number(b.exact) - Number(a.exact) ||
      b.nameHits - a.nameHits || b.totalHits - a.totalHits || byName(a.material, b.material))
    .map(({ material }) => material);
}

export function searchMaterials(materials, { query = '', category, limit }) {
  const candidates = category
    ? materials.filter((material) => material.category?.some((value) => normalized(value) === normalized(category)))
    : materials;
  return rankMaterials(candidates, query).slice(0, limit).map((material) => ({
    name: material.name,
    category: material.category,
    group: material.group,
    color: linearRgb(material.color),
    metalness: material.metalness,
    roughness: material.roughness,
    ior: material.ior,
  }));
}

function editDistance(a, b) {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(current[j - 1] + 1, previous[j] + 1,
        previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
    }
    previous = current;
  }
  return previous[b.length];
}

export function findMaterial(materials, name) {
  const input = normalized(name);
  const exact = materials.filter((material) => normalized(material.name) === input);
  if (exact.length === 1) return { material: exact[0] };

  const partial = exact.length ? exact : materials.filter((material) =>
    input && normalized(material.name).includes(input));
  if (partial.length === 1) return { material: partial[0] };
  if (partial.length > 1) {
    return { ambiguous: true, closeNames: partial.sort(byName).slice(0, 5).map(({ name }) => name) };
  }

  const ranked = rankMaterials(materials, name);
  const similar = materials.map((material) => ({ material, distance: editDistance(input, normalized(material.name)) }))
    .filter(({ distance }) => distance <= Math.max(1, Math.floor(input.length / 3)))
    .sort((a, b) => a.distance - b.distance || byName(a.material, b.material))
    .map(({ material }) => material.name);
  const closeNames = [...new Set([...ranked.map((material) => material.name), ...similar])].slice(0, 5);
  return { ambiguous: false, closeNames };
}

const MATERIAL_UNITS = {
  density: 'kg/m³',
  subsurfaceRadius: 'cm',
  transmissionDepth: 'cm',
  transmissionDispersion: 'Abbe number',
  thinFilmThickness: 'nm',
  viscosity: 'mPa·s at 20 °C',
  surfaceTension: 'mN/m at 20 °C',
  volumeCoefficients: { absorption: 'cm⁻¹', scattering: 'cm⁻¹' },
};

export function describeMaterial(material, license = CC0) {
  const values = { ...material };
  if (values.color) values.color = linearEntries(values.color);
  if (values.specularColor) {
    values.specularColor = values.specularColor.map((entry) => ({ ...entry, color: linearEntries(entry.color) }));
  }
  if (values.complexIor) values.complexIor = linearEntries(values.complexIor);
  if (values.volumeCoefficients) {
    values.volumeCoefficients = Object.fromEntries(
      Object.entries(values.volumeCoefficients).filter(([, entries]) => entries)
        .map(([key, entries]) => [key, linearEntries(entries)]),
    );
  }
  return {
    ...values,
    colorSpace: LINEAR,
    units: Object.fromEntries(Object.entries(MATERIAL_UNITS).filter(([key]) => material[key] !== undefined)),
    sourceUrl: MATERIALS_URL,
    license,
  };
}
