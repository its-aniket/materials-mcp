import { keywords } from './materials.js';
import { CC0, TEXTURE_ID } from './sources.js';

const modifiers = new Set([
  'red', 'orange', 'yellow', 'green', 'blue', 'purple', 'violet', 'pink', 'brown',
  'black', 'white', 'gray', 'grey', 'beige', 'cream', 'tan', 'teal', 'cyan', 'magenta',
  'navy', 'indigo', 'lavender', 'maroon', 'burgundy', 'turquoise',
  'dark', 'light', 'pale', 'bright', 'deep', 'warm', 'cool', 'muted',
  'brushed', 'polished', 'rough', 'smooth', 'matte', 'matt', 'glossy', 'satin', 'shiny',
  'anodized', 'anodised', 'coated', 'painted', 'stained', 'textured', 'unpainted', 'unpolished',
  'old', 'new', 'aged', 'worn', 'weathered', 'distressed', 'rusty', 'clean', 'dirty',
  'clear', 'transparent', 'translucent', 'opaque', 'small', 'large', 'fine', 'coarse',
  'natural', 'artificial', 'raw', 'soft', 'hard', 'flat', 'wet', 'dry', 'faded', 'damaged',
]);

const isSpecificWord = (word) => !modifiers.has(word) && !/^\p{N}+$/u.test(word);

function queryVariants(query, fallback) {
  const words = keywords(query);
  if (!words.length) return [];
  const exact = words.join(' ');
  if (!fallback) return [exact];

  const head = [...words].reverse().find(isSpecificWord);
  const variants = [
    words.slice(1),
    words.slice(0, -1),
    ...words.slice(-3).reverse().map((word) => [word]),
    words.slice(0, 1),
  ];
  const shorter = variants.filter((variant) => variant.some(isSpecificWord))
    .sort((a, b) => Number(b.includes(head)) - Number(a.includes(head)));
  return [...new Set([exact, ...shorter.map((variant) => variant.join(' '))])];
}

export async function searchTextures(sources, query, limit, { fallback = true } = {}) {
  let queryUsed = null;
  for (const q of queryVariants(query, fallback)) {
    queryUsed = q;
    const { assets, totalResults } = await sources.textures({ q, limit, offset: 0, sort: 'popular' });
    if (assets.length) {
      return {
        queryUsed,
        totalResults: totalResults ?? assets.length,
        textures: assets.slice(0, limit).map(summarizeTexture),
      };
    }
  }
  return { queryUsed, totalResults: 0, textures: [] };
}

export async function findTexture(sources, id) {
  if (!TEXTURE_ID.test(id)) throw new Error('Invalid ambientCG texture ID.');
  const { assets } = await sources.textures({ id, limit: 1 });
  return assets.find((asset) => asset.id.toLowerCase() === id.toLowerCase());
}

function summarizeTexture(asset) {
  return {
    id: asset.id,
    title: asset.title,
    pageUrl: asset.url,
    maps: asset.maps,
    thumbnailUrl: asset.thumbnails?.['256-WEBP'],
  };
}

function describeDownload({ attributes, extension, size, url }) {
  return {
    attributes,
    extension,
    resolution: attributes.match(/^(\d+K)(?:-|$)/i)?.[1].toUpperCase() ?? null,
    sizeBytes: size,
    url,
  };
}

export function describeTexture(asset) {
  return {
    ...summarizeTexture(asset),
    type: asset.type,
    tags: asset.tags,
    thumbnails: asset.thumbnails,
    shortDescription: asset.shortDescription,
    dimensions: asset.dimensions,
    technique: asset.technique,
    downloads: asset.downloads.map(describeDownload),
    license: CC0,
    licenseUrl: 'https://creativecommons.org/publicdomain/zero/1.0/',
  };
}

export function textureFiles(asset) {
  if (!TEXTURE_ID.test(asset.id)) throw new Error('Invalid ambientCG texture ID.');
  const archives = asset.downloads.filter(({ attributes, extension }) =>
    /^\d{1,3}K-(?:JPG|PNG)$/.test(attributes) && extension.toLowerCase() === 'zip');
  const archive = archives.find(({ attributes }) => attributes === '1K-JPG') ?? archives[0];
  if (!archive) return null;

  const extension = archive.attributes.split('-')[1].toLowerCase();
  const base = `${asset.id}_${archive.attributes}`;
  const available = new Set(asset.maps.map((map) => map.toLowerCase()));
  const files = {};
  for (const [role, suffix] of Object.entries({
    color: 'Color',
    normal: 'NormalGL',
    roughness: 'Roughness',
    metalness: 'Metalness',
    displacement: 'Displacement',
  })) {
    if (available.has(role) || (role === 'normal' && available.has('normalgl'))) {
      files[role] = `${base}_${suffix}.${extension}`;
    }
  }
  return { download: describeDownload(archive), files };
}
