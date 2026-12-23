import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';

const materials = JSON.parse(await readFile(new URL('./fixtures/materials.json', import.meta.url)));
const ambient = JSON.parse(await readFile(new URL('./fixtures/ambientcg-search.json', import.meta.url)));
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const emptyTextures = { totalResults: 0, assets: [] };

function fixtures(url) {
  if (url.hostname === 'api.physicallybased.info') return json(materials);
  const { searchParams } = url;
  if (searchParams.has('id')) {
    return json({ assets: ambient.assets.filter(({ id }) => id === searchParams.get('id')) });
  }
  return json(searchParams.get('q') === 'aluminum' ? ambient : emptyTextures);
}

async function connect(t, respond = fixtures, options = {}) {
  const requests = [];
  const server = createServer({
    ...options,
    fetchImpl: async (address, init) => {
      const url = new URL(address);
      assert.ok(['api.physicallybased.info', 'ambientcg.com'].includes(url.hostname));
      assert.equal(init.headers['User-Agent'], 'materials-mcp/0.1.0');
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal instanceof AbortSignal);
      requests.push(url);
      return respond(url, init);
    },
  });
  const client = new Client({ name: 'materials-mcp-test', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(() => client.close());
  return {
    client,
    requests,
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
  };
}

function success(response) {
  assert.equal(response.isError, undefined, response.content[0].text);
  assert.deepEqual(JSON.parse(response.content[0].text), response.structuredContent);
  return response.structuredContent;
}

test('registers five read-only tools and validates their inputs before fetching', async (t) => {
  const { client, call, requests } = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name), [
    'search_materials', 'get_material', 'search_textures', 'get_texture', 'material_recipe',
  ]);
  for (const { annotations } of tools) {
    assert.deepEqual(annotations, { readOnlyHint: true, openWorldHint: true });
  }
  for (const [tool, inputs] of [
    ['get_texture', { id: '../bad' }],
    ['search_textures', { query: 'x'.repeat(161) }],
    ['search_materials', { limit: 0 }],
    ['material_recipe', { name: 'Gold', target: 'other' }],
  ]) {
    const response = await call(tool, inputs);
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /validation/i);
  }
  assert.equal(requests.length, 0);
});

test('ranks name matches first and counts matches from tags, category, group, and description', async (t) => {
  const { call } = await connect(t);
  const search = async (query) => success(await call('search_materials', { query })).materials.map(({ name }) => name);
  assert.deepEqual(await search('clay plasticine car'), ['Clay', 'Car Paint']);
  assert.deepEqual(await search('glass acrylic enamel'), ['Glass (Borosilicate)', 'Car Paint']);
  assert.deepEqual(await search('metal mirror organic'), ['Aluminum', 'Car Paint', 'Gold', 'Soap Bubble']);
  assert.deepEqual(await search('epidermis skin'), ['Skin I']);
  const metals = success(await call('search_materials', { category: 'mETAL', limit: 1 }));
  assert.deepEqual(metals.materials.map(({ name }) => name), ['Aluminum']);
  assert.equal(metals.colorSpace, 'srgb-linear');
  assert.deepEqual(metals.materials[0].color, [0.916, 0.923, 0.924]);
  assert.equal(success(await call('search_materials')).materials.length, materials.data.length);
});

test('accepts both aluminum spellings, ignores unmatched modifiers, and returns full linear values', async (t) => {
  const { call } = await connect(t);
  const names = async (query) => success(await call('search_materials', { query })).materials.map(({ name }) => name);
  assert.deepEqual(await names('Brushed Aluminium'), ['Aluminum']);
  assert.deepEqual(await names('brushed aluminum'), ['Aluminum']);
  const full = success(await call('get_material', { name: 'aLUMINIUM' }));
  assert.equal(full.name, 'Aluminum');
  assert.deepEqual(full.color, [{ colorSpace: 'srgb-linear', color: [0.916, 0.923, 0.924] }]);
  assert.equal(full.complexIor.length, 1);
  assert.equal(full.specularColor[1].color.length, 1);
  assert.deepEqual(full.density, [2700]);
  assert.equal(full.units.density, 'kg/m³');
  assert.equal(full.sourceUrl, 'https://api.physicallybased.info/v2/materials');
  assert.deepEqual(full.references, materials.data[0].references);
  assert.equal(success(await call('get_material', { name: 'bOROSILICATE' })).name, 'Glass (Borosilicate)');
});

test('returns not-found and ambiguous names as MCP tool errors with suggestions', async (t) => {
  const extra = { ...materials.data.find(({ name }) => name === 'Glass (Borosilicate)'), name: 'Glass (Soda-Lime)' };
  const { call } = await connect(t, (url) => url.hostname === 'api.physicallybased.info'
    ? json({ ...materials, data: [...materials.data, extra] })
    : fixtures(url));
  const missing = await call('get_material', { name: 'Alumnium' });
  assert.equal(missing.isError, true);
  assert.match(missing.structuredContent.error, /No material matched/);
  assert.ok(missing.structuredContent.closeNames.includes('Aluminum'));
  const ambiguous = await call('get_material', { name: 'glass' });
  assert.equal(ambiguous.isError, true);
  assert.match(ambiguous.structuredContent.error, /ambiguous/);
  assert.deepEqual(ambiguous.structuredContent.closeNames, ['Glass (Borosilicate)', 'Glass (Soda-Lime)']);
});

test('reports the effective ambientCG query after fallback and preserves all downloads', async (t) => {
  const { call, requests } = await connect(t);
  const result = success(await call('search_textures', { query: 'Brushed Aluminium', limit: 2 }));
  assert.equal(result.queryUsed, 'aluminum');
  assert.equal(result.totalResults, 6);
  assert.deepEqual(result.textures.map(({ id }) => id), ['Metal050A', 'Metal050C']);
  assert.deepEqual(requests.map((url) => url.searchParams.get('q')), ['brushed aluminum', 'aluminum']);
  const params = requests[0].searchParams;
  assert.equal(requests[0].pathname, '/api/v3/assets');
  assert.equal(params.get('type'), 'material');
  assert.equal(params.get('limit'), '2');
  assert.equal(params.get('offset'), '0');
  assert.equal(params.get('sort'), 'popular');
  assert.equal(params.get('include'), 'type,title,url,downloads,tags,maps,thumbnails,shortDescription,dimensions,technique');

  const asset = success(await call('get_texture', { id: 'Metal050A' }));
  assert.equal(asset.pageUrl, ambient.assets[0].url);
  assert.equal(asset.license, 'CC0 1.0 Universal');
  assert.deepEqual(asset.maps, ambient.assets[0].maps);
  assert.equal(asset.downloads.length, ambient.assets[0].downloads.length);
  assert.deepEqual(asset.downloads[0], {
    attributes: '1K-JPG', extension: 'zip', resolution: '1K',
    sizeBytes: 2648186, url: 'https://ambientcg.com/get?file=Metal050A_1K-JPG.zip',
  });
  const missing = await call('get_texture', { id: 'Missing00' });
  assert.equal(missing.isError, true);
  assert.match(missing.structuredContent.error, /No ambientCG material texture matched/);
});

test('prefers the last surface term and skips modifier-only fallback queries', async (t) => {
  const misleadingMatches = ['old marble', 'red', 'black', 'brushed', 'dark'];
  const { call, requests } = await connect(t, (url) => {
    const query = url.searchParams.get('q');
    return ['tile', ...misleadingMatches].includes(query) ? json(ambient) : fixtures(url);
  });
  const preferred = success(await call('search_textures', { query: 'Old Marble Tile' }));
  assert.equal(preferred.queryUsed, 'tile');
  assert.deepEqual(requests.splice(0).map((url) => url.searchParams.get('q')), ['old marble tile', 'marble tile', 'tile']);

  const unmatched = success(await call('search_textures', { query: 'Dark Red' }));
  assert.deepEqual(unmatched.textures, []);
  assert.deepEqual(requests.splice(0).map((url) => url.searchParams.get('q')), ['dark red']);
  const exact = success(await call('search_textures', { query: 'Red' }));
  assert.equal(exact.queryUsed, 'red');
  assert.ok(exact.textures.length);

  requests.length = 0;
  const custom = success(await call('material_recipe', {
    name: 'Car Paint', target: 'threejs', textureQuery: 'Brushed Aluminum Black',
  }));
  assert.equal(custom.textureQueryUsed, 'aluminum');
  assert.ok(custom.textureSuggestions.length);
  assert.deepEqual(requests.filter((url) => url.hostname === 'ambientcg.com').map((url) => url.searchParams.get('q')), [
    'brushed aluminum black', 'aluminum black', 'brushed aluminum', 'aluminum',
  ]);
});

test('searches only the base material name for default recipe textures and warns on no match', async (t) => {
  const cases = [
    ['Glass (Soda-lime)', 'Glass'],
    ['Wine (Red)', 'Wine'],
    ['Car Paint', 'Car Paint'],
    ['Aluminum (Anodized Black)', 'Aluminum'],
    ['Skin II', 'Skin'],
    ['Steel (Brushed (Fine)) Sheet 2', 'Steel Sheet'],
  ];
  const { call, requests } = await connect(t, (url) => {
    if (url.hostname === 'api.physicallybased.info') {
      return json({ ...materials, data: cases.map(([name]) => ({ name })) });
    }
    const unrelated = ['lime', 'red', 'paint', 'black', 'ii', 'sheet'];
    return json(unrelated.includes(url.searchParams.get('q')) ? ambient : emptyTextures);
  });
  for (const [name, base] of cases) {
    const recipe = success(await call('material_recipe', { name, target: 'threejs' }));
    assert.equal(recipe.textureQueryRequested, base);
    assert.equal(recipe.textureQueryUsed, base.toLowerCase());
    assert.deepEqual(recipe.textureSuggestions, []);
    assert.match(recipe.warnings.join(' '), /no matching texture.*textureQuery/i);
  }
  assert.deepEqual(requests.slice(1).map((url) => url.searchParams.get('q')), cases.map(([, base]) => base.toLowerCase()));
});

test('generates linear metal recipes and uses F82 only in the Blender snippet', async (t) => {
  const { call } = await connect(t);
  const blender = success(await call('material_recipe', { name: 'aluminium', target: 'blender' }));
  assert.match(blender.code, /"Base Color"\].default_value = \(0.916, 0.923, 0.924, 1\)/);
  assert.match(blender.code, /"Metallic"\].default_value = 1/);
  assert.match(blender.code, /"Specular Tint"\].default_value = \(0.91, 0.936, 0.959, 1\)/);
  assert.match(blender.code, /Roughness.*Surface-finish default/);
  assert.doesNotMatch(blender.code, /inputs\["IOR"\]/);
  assert.equal(blender.textureQueryUsed, 'aluminum');
  assert.equal(blender.textureSuggestions.length, 3);
  assert.equal(blender.selectedTexture, undefined);

  const three = success(await call('material_recipe', { name: 'aluminium', target: 'threejs' }));
  assert.match(three.code, /new THREE.MeshPhysicalMaterial\(\)/);
  assert.match(three.code, /color.setRGB\(0.916, 0.923, 0.924, THREE.LinearSRGBColorSpace\)/);
  assert.match(three.code, /metalness = 1/);
  assert.match(three.code, /roughness = 0; \/\/ Surface-finish default/);
  assert.doesNotMatch(three.code, /\.ior =|specular|attenuation/);
});

test('generates glass transmission for both targets and converts three.js distance and dispersion', async (t) => {
  const { call } = await connect(t);
  const blender = success(await call('material_recipe', { name: 'glass', target: 'blender' }));
  assert.match(blender.code, /"IOR"\].default_value = 1.52/);
  assert.match(blender.code, /"Transmission Weight"\].default_value = 1/);
  assert.equal(blender.material.transmissionDepth, 50);
  assert.equal(blender.material.units.transmissionDepth, 'cm');
  assert.deepEqual(blender.material.volumeCoefficients.absorption, [
    { colorSpace: 'srgb-linear', color: [0.00237, 0.0018, 0.00301] },
  ]);

  const three = success(await call('material_recipe', { name: 'glass', target: 'threejs' }));
  assert.match(three.code, /transmission = 1/);
  assert.match(three.code, /dispersion = 0.3125/);
  assert.match(three.code, /material\.color.setRGB\(1, 1, 1, THREE.LinearSRGBColorSpace\)/);
  assert.match(three.code, /attenuationDistance = 0\.5;/);
  assert.match(three.code, /attenuationColor.setRGB\(0.988, 0.992, 0.985, THREE.LinearSRGBColorSpace\)/);
  assert.match(three.code, /material\.thickness = 0\.5; \/\/ Placeholder.*actual mesh thickness/);

  const diamond = success(await call('material_recipe', { name: 'Diamond', target: 'threejs' }));
  assert.equal(diamond.material.ior, 2.4168);
  assert.match(diamond.code, /ior = 2.333; \/\/ Clamped from 2.4168/);
  assert.doesNotMatch(diamond.code, /attenuation/);
});

test('generates thin film using the typical value for Blender and the reported range for three.js', async (t) => {
  const { call } = await connect(t);
  const blender = success(await call('material_recipe', { name: 'Soap Bubble', target: 'blender' }));
  assert.deepEqual(blender.material.thinFilmThickness, [10, 1000, 500]);
  assert.equal(blender.material.units.thinFilmThickness, 'nm');
  assert.match(blender.code, /if "Thin Film Thickness" in bsdf.inputs:\n    bsdf.inputs\["Thin Film Thickness"\].default_value = 500/);
  assert.match(blender.code, /"Thin Film IOR"\].default_value = 1.4/);
  const three = success(await call('material_recipe', { name: 'Soap Bubble', target: 'threejs' }));
  assert.match(three.code, /iridescence = 1/);
  assert.match(three.code, /iridescenceIOR = 1.4/);
  assert.match(three.code, /iridescenceThicknessRange = \[10, 1000\]/);

  const paint = success(await call('material_recipe', { name: 'Car Paint', target: 'blender' }));
  assert.match(paint.code, /"Coat IOR"\].default_value = 1.6.*Coat Weight is the user's choice/);
  assert.doesNotMatch(paint.code, /inputs\["Coat Weight"\]/);
});

test('handles single and two-value thickness records and escapes generated names', async (t) => {
  const single = { name: 'Film "A"\n</script>', thinFilmThickness: [150], diffuseRoughness: 0.2 };
  const range = { name: 'Range Film', thinFilmThickness: [100, 400] };
  const { call } = await connect(t, (url) => url.hostname === 'api.physicallybased.info'
    ? json({ ...materials, data: [single, range] })
    : fixtures(url));

  const three = success(await call('material_recipe', { name: single.name, target: 'threejs' }));
  assert.match(three.code, /iridescenceThicknessRange = \[150, 150\]/);
  assert.doesNotMatch(three.code, /<\/script>|material\.(color|metalness|roughness|ior)\b/);
  const body = three.code.slice(three.code.indexOf('\n'));
  const emitted = Function('THREE', body + '\nreturn material;')({ MeshPhysicalMaterial: class {} });
  assert.equal(emitted.name, single.name);

  const blender = success(await call('material_recipe', { name: single.name, target: 'blender' }));
  assert.match(blender.code, /Thin Film Thickness"\].default_value = 150/);
  assert.match(blender.code, /if "Diffuse Roughness" in bsdf.inputs:\n    bsdf.inputs\["Diffuse Roughness"\].default_value = 0.2/);
  assert.doesNotMatch(blender.code, /<\/script>|inputs\["Base Color"\]/);

  const ranged = success(await call('material_recipe', { name: range.name, target: 'blender' }));
  assert.match(ranged.code, /Thin Film Thickness"\].default_value = 100.*reported minimum/);
});

test('uses the selected archive map names and spaces, replacing scalar factors in both targets', async (t) => {
  const { call } = await connect(t);
  const args = { name: 'Aluminum', textureId: 'Metal050A' };
  const three = success(await call('material_recipe', { ...args, target: 'threejs' }));
  const blender = success(await call('material_recipe', { ...args, target: 'blender' }));
  assert.equal(three.selectedTexture.id, args.textureId);
  assert.equal(three.codeDownload.attributes, '1K-JPG');
  assert.match(three.code, /color.setRGB\(1, 1, 1, THREE.LinearSRGBColorSpace\)/);
  assert.match(three.code, /roughness = 1/);
  assert.match(three.code, /metalness = 1/);
  assert.match(three.code, /"Metal050A_1K-JPG_Color.jpg", THREE.SRGBColorSpace/);
  assert.match(blender.code, /"Metal050A_1K-JPG_Color.jpg", "sRGB"/);
  for (const map of ['NormalGL', 'Roughness', 'Metalness', 'Displacement']) {
    const filename = JSON.stringify(`Metal050A_1K-JPG_${map}.jpg`);
    assert.ok(three.code.includes(`${filename}, THREE.NoColorSpace`));
    assert.ok(blender.code.includes(`${filename}, "Non-Color"`));
  }
  assert.doesNotMatch(three.code + blender.code, /NormalDX/);
  assert.doesNotMatch(blender.code, /inputs\["(?:Metallic|Base Color|Roughness)"\].default_value/);
  assert.match(blender.code, /ShaderNodeNormalMap/);
  assert.match(blender.code, /ShaderNodeDisplacement/);
  assert.match(blender.code, /displacement.inputs\["Scale"\]\.default_value = 0\.02 +# Unmeasured placeholder\. Tune/);
  assert.match(three.code, /material\.displacementScale = 0\.01; \/\/ Unmeasured placeholder\. Tune/);
});

test('only loads advertised maps and uses an available PNG archive when necessary', async (t) => {
  const asset = { ...ambient.assets[0], maps: ['normal', 'roughness'], downloads: [ambient.assets[0].downloads[5]] };
  const { call } = await connect(t, (url) => url.searchParams.has('id') ? json({ assets: [asset] }) : fixtures(url));
  const { code, codeDownload } = success(await call('material_recipe', {
    name: 'Aluminum', textureId: asset.id, target: 'threejs',
  }));
  assert.equal(codeDownload.attributes, '2K-PNG');
  assert.match(code, /Metal050A_2K-PNG_NormalGL.png/);
  assert.match(code, /Metal050A_2K-PNG_Roughness.png/);
  assert.match(code, /color.setRGB\(0.916, 0.923, 0.924/);
  assert.doesNotMatch(code, /Color.png|Metalness.png|Displacement.png|displacementScale/);
});

test('keeps scalar recipes usable when ambientCG fails and reports material failures as tool errors', async (t) => {
  const { call } = await connect(t, (url) => url.hostname === 'ambientcg.com' ? json({}, 503) : fixtures(url));
  const result = success(await call('material_recipe', {
    name: 'Aluminum', target: 'threejs', textureId: 'Metal050A',
  }));
  assert.equal(result.material.name, 'Aluminum');
  assert.match(result.code, /MeshPhysicalMaterial/);
  assert.deepEqual(result.textureSuggestions, []);
  assert.equal(result.textureQueryUsed, null);
  assert.equal(result.warnings.length, 2);
  assert.match(result.warnings.join(' '), /ambientCG returned HTTP 503/);
  assert.doesNotMatch(result.code, /TextureLoader/);
  const failedSearch = await call('search_textures', { query: 'aluminum' });
  assert.equal(failedSearch.isError, true);
  assert.match(failedSearch.structuredContent.error, /ambientCG returned HTTP 503/);

  const failingMaterials = await connect(t, () => { throw new Error('simulated network failure'); });
  const failure = await failingMaterials.call('get_material', { name: 'Aluminum' });
  assert.equal(failure.isError, true);
  assert.match(failure.structuredContent.error, /Could not reach physicallybased.info/);
});

test('keeps valid records alongside malformed records and treats null optional fields as absent', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const firstAsset = { ...ambient.assets[0], shortDescription: null, thumbnails: null, downloads: [] };
  const invalidAsset = { ...ambient.assets[1], downloads: null };
  const firstMaterial = { ...materials.data[0], roughness: null, density: null };
  const { call } = await connect(t, (url) => {
    if (url.hostname === 'api.physicallybased.info') {
      return json({ ...materials, data: [firstMaterial, { name: null }, materials.data[1]] });
    }
    const assets = url.searchParams.has('id') ? [firstAsset] : [firstAsset, invalidAsset, ambient.assets[2]];
    return json({ assets });
  });

  const textures = success(await call('search_textures', { query: 'aluminum' }));
  assert.deepEqual(textures.textures.map(({ id }) => id), [firstAsset.id, ambient.assets[2].id]);
  const asset = success(await call('get_texture', { id: firstAsset.id }));
  assert.equal('shortDescription' in asset, false);
  assert.equal('thumbnails' in asset, false);
  assert.deepEqual(asset.downloads, []);

  const found = success(await call('search_materials'));
  assert.deepEqual(found.materials.map(({ name }) => name), [firstMaterial.name, materials.data[1].name]);
  const material = success(await call('get_material', { name: firstMaterial.name }));
  assert.equal('roughness' in material, false);
  assert.equal('density' in material, false);
  assert.equal('density' in material.units, false);

  assert.deepEqual(log.mock.calls.map(({ arguments: [message] }) => message), [
    'ambientCG skipped an invalid record (assets.1.downloads).',
    'physicallybased.info skipped an invalid record (data.1.name).',
  ]);
});

test('rejects invalid envelopes but accepts empty lists from both sources', async (t) => {
  const attempts = { 'api.physicallybased.info': 0, 'ambientcg.com': 0 };
  const { call } = await connect(t, (url) => {
    const first = attempts[url.hostname]++ === 0;
    if (url.hostname === 'api.physicallybased.info') return json({ header: {}, data: first ? {} : [] });
    return json(first ? { ...emptyTextures, totalResults: '0' } : emptyTextures);
  });
  const badMaterials = await call('search_materials');
  assert.equal(badMaterials.isError, true);
  assert.match(badMaterials.structuredContent.error, /unexpected response shape \(data\)/);
  assert.deepEqual(success(await call('search_materials')).materials, []);
  const badTextures = await call('search_textures', { query: 'aluminum' });
  assert.equal(badTextures.isError, true);
  assert.match(badTextures.structuredContent.error, /unexpected response shape \(totalResults\)/);
  assert.deepEqual(success(await call('search_textures', { query: 'aluminum' })).textures, []);
});

test('validates upstream payloads and does not cache failures', async (t) => {
  let attempts = 0;
  const { call } = await connect(t, (url) => {
    if (url.hostname === 'ambientcg.com') return json({ assets: [{ ...ambient.assets[0], downloads: {} }] });
    attempts += 1;
    if (attempts === 1) return new Response('<not JSON>');
    if (attempts === 2) return json({ header: {}, data: [{ name: 'Aluminum', roughness: 'smooth' }] });
    return fixtures(url);
  });
  const invalidJson = await call('search_materials');
  assert.equal(invalidJson.isError, true);
  assert.match(invalidJson.structuredContent.error, /invalid JSON/);
  const invalidShape = await call('search_materials');
  assert.equal(invalidShape.isError, true);
  assert.match(invalidShape.structuredContent.error, /unexpected response shape \(data.0.roughness\)/);
  assert.equal(success(await call('search_materials')).materials.length, materials.data.length);
  const invalidAsset = await call('get_texture', { id: 'Metal050A' });
  assert.equal(invalidAsset.isError, true);
  assert.match(invalidAsset.structuredContent.error, /unexpected response shape \(assets.0.downloads\)/);
});

test('shares requests in flight and applies source-specific cache expiration', async (t) => {
  let time = 0;
  const { call, requests } = await connect(t, async (url) => {
    await new Promise((resolve) => setImmediate(resolve));
    return fixtures(url);
  }, { now: () => time });
  const search = () => call('search_textures', { query: 'aluminum' });
  for (const response of await Promise.all([call('search_materials'), call('search_materials'), search(), search()])) {
    success(response);
  }
  assert.equal(requests.length, 2);
  const hour = 60 * 60 * 1000;
  time = hour - 1;
  await search();
  assert.equal(requests.length, 2);
  time = hour;
  await search();
  await call('search_materials');
  assert.equal(requests.length, 3);
  time = 24 * hour;
  await call('search_materials');
  assert.equal(requests.length, 4);
});

test('evicts old cache entries and surfaces the timeout as a tool error', async (t) => {
  const { call, requests } = await connect(t, () => json(ambient), { cacheSize: 2 });
  for (const query of ['a', 'b', 'a', 'c', 'b']) {
    success(await call('search_textures', { query }));
  }
  assert.deepEqual(requests.map((url) => url.searchParams.get('q')), ['a', 'b', 'c', 'b']);

  const timed = await connect(t, (_, { signal }) => new Promise((resolve, reject) => {
    const keepAlive = setTimeout(resolve, 1000);
    signal.addEventListener('abort', () => {
      clearTimeout(keepAlive);
      reject(signal.reason);
    }, { once: true });
  }), { timeoutMs: 5 });
  const response = await timed.call('search_materials');
  assert.equal(response.isError, true);
  assert.match(response.structuredContent.error, /physicallybased.info request timed out/);
});
