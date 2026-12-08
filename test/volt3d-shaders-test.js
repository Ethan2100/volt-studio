// shader3d / shadercode3d: parsing, error messages, codegen, and the runtime
// registry (the GLSL itself is compiled for real in a browser by the
// screenshot checks; here we check the plumbing without a GPU).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { compile } = require('../compiler/volt');

let passed = 0;
const ok = (name, fn) => { fn(); passed++; console.log('  ok ' + name); };

ok('shader3d with a name and with a colour compile to runtime calls', () => {
  const { code } = compile('#html\nworld3d "#000"\nlet r = ball3d(0, 0, 0, 50, "#999")\nshader3d r, "lava"\nshader3d r, "water", "#2a7fb8"\nshader3d r, "none"\n');
  assert.ok(code.includes('__shader3d(r, "lava", null)'));
  assert.ok(code.includes('__shader3d(r, "water", "#2a7fb8")'));
  assert.ok(code.includes('__shader3d(r, "none", null)'));
  assert.ok(code.includes('function __shader3d'), 'Volt3D runtime is included');
});

ok('shadercode3d keeps GLSL with commas and parentheses intact', () => {
  const glsl = 'col = mix(base * 0.3, vec3(0.4, 1.0, 0.2), fbm3(pos * 3.0 + t)) * light;';
  const { code } = compile(`#html\nworld3d "#000"\nshadercode3d "toxic", "${glsl}"\n`);
  assert.ok(code.includes('__shadercode3d("toxic", ' + JSON.stringify(glsl) + ')'));
});

ok('wrong argument counts give a readable error', () => {
  assert.throws(() => compile('#html\nworld3d "#000"\nlet r = ball3d(0,0,0,5,"#fff")\nshader3d r\n'), /shader3d' needs an object and a shader name/);
  assert.throws(() => compile('#html\nworld3d "#000"\nshadercode3d "x"\n'), /shadercode3d' needs a name and the GLSL/);
});

ok('other 3D commands still parse (shader cases are outside their fall-through)', () => {
  const { code } = compile('#html\nworld3d "#000"\ncamera3d 0, 100, 200, 0, -10\nlet b = block3d(0,0,0,10,10,10,"#fff")\nmove3d b, 1, 2, 3\n');
  assert.ok(code.includes('__camera3d(') && code.includes('__move3d('));
});

ok('runtime: presets, custom registry, none-restore and unknown-name error', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'volt3d.js'), 'utf8');
  const section = src.slice(src.indexOf('// ---- shader3d:'));
  // Minimal stand-ins for THREE and the object table - enough to exercise the logic.
  class Color { constructor(c) { this.c = c; } set(c) { this.c = c; } getHexString() { return '888888'; } }
  const THREE = {
    Color, UniformsUtils: { merge: (list) => Object.assign({}, ...list.map((u) => Object.assign({}, u))) }, UniformsLib: { fog: {} },
    ShaderMaterial: function (o) { Object.assign(this, o); this.type = 'ShaderMaterial'; this.userData = {}; this.dispose = () => { this.disposed = true; }; },
    DoubleSide: 2, FrontSide: 0, AdditiveBlending: 2, NormalBlending: 1,
  };
  const orig = { type: 'MeshStandardMaterial', color: new Color('#888') };
  const mesh = { isMesh: true, userData: {}, material: orig, traverse(f) { f(this); } };
  const objs = [{ mesh, color: '#888' }];
  const run = new Function('THREE', '__o3', '__r3', section + '; return { __shader3d, __shadercode3d, __SHADERS3 };');
  const api = run(THREE, (id) => objs[id], null);
  assert.deepStrictEqual(Object.keys(api.__SHADERS3).sort(), ['dissolve', 'forcefield', 'glass', 'hologram', 'lava', 'plasma', 'water']);
  api.__shader3d(0, 'Lava');
  assert.strictEqual(mesh.material.type, 'ShaderMaterial');
  assert.ok(mesh.material.fragmentShader.includes('smoothstep(0.45, 0.62, n)'));
  assert.strictEqual(mesh.material.uniforms.uColor.value.c, '#ff5a1a');
  api.__shader3d(0, 'hologram', '#ff00ff');
  assert.strictEqual(mesh.material.uniforms.uColor.value.c, '#ff00ff');
  assert.strictEqual(mesh.material.transparent, true);
  assert.strictEqual(mesh.userData.__shOrig, orig, 'original kept once, not replaced by the previous shader');
  api.__shadercode3d('Toxic', 'col = base; alpha = 0.5;');
  api.__shader3d(0, 'toxic');
  assert.ok(mesh.material.fragmentShader.includes('col = base; alpha = 0.5;'));
  assert.strictEqual(mesh.material.transparent, true, 'a body that sets alpha is drawn transparent');
  api.__shader3d(0, 'none');
  assert.strictEqual(mesh.material, orig);
  assert.throws(() => api.__shader3d(0, 'lavaa'), /no shader called "lavaa"/);
});

ok('World Studio inlines the same shader code it previews with', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'plugins', 'world-studio', 'index.html'), 'utf8');
  assert.ok(html.includes('const __SHADERS3') && html.includes('function __shMat3'), 'rebuild World Studio (node plugins/world-studio/build.js)');
});

console.log(`volt3d-shaders-test: ${passed} passed`);
