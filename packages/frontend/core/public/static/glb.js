import * as THREE from 'three';
import { OrbitControls } from './three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from './three/examples/jsm/loaders/GLTFLoader.js';

const select = document.querySelector('select');
const status = document.querySelector('output');

function readManifest() {
  const { workspace, scenes, initial } = JSON.parse(
    decodeURIComponent(location.hash.slice(1)),
  );
  if (
    typeof workspace !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(workspace) ||
    !Array.isArray(scenes) ||
    !Number.isInteger(initial) ||
    initial < 0 ||
    initial >= scenes.length ||
    scenes.length > 128 ||
    !scenes.every(
      (s) =>
        typeof s.name === 'string' &&
        typeof s.id === 'string' &&
        /^[a-f0-9]{64}$/.test(s.id) &&
        Array.isArray(s.matrix) &&
        s.matrix.length === 16 &&
        s.matrix.every(Number.isFinite) &&
        Number.isFinite(s.aspect) &&
        s.aspect > 0 &&
        Number.isFinite(s.fov) &&
        s.fov > 0 &&
        s.fov < 180 &&
        Number.isFinite(s.scale) &&
        s.scale >= 0,
    )
  )
    throw Error();
  return { workspace, scenes, initial };
}

async function download(workspace, id, signal) {
  const response = await fetch(
    '../api/workspaces/' + workspace + '/blobs/' + id + '?redirect=manual',
    {
      signal,
      mode: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    },
  );
  if (!response.ok) throw Error();
  if (!response.headers.get('Content-Type')?.startsWith('application/json'))
    return response.arrayBuffer();
  const { url } = await response.json();
  if (new URL(url).protocol !== 'https:') throw Error();
  const blob = await fetch(url, {
    signal,
    credentials: 'omit',
    redirect: 'error',
  });
  if (!blob.ok) throw Error();
  return blob.arrayBuffer();
}

function dispose(scene) {
  const resources = new Set();
  scene.traverse((object) => {
    if (object.geometry) resources.add(object.geometry);
    for (const material of [object.material].flat().filter(Boolean)) {
      resources.add(material);
      for (const value of Object.values(material))
        if (value?.isTexture) resources.add(value);
    }
  });
  for (const resource of resources) {
    resource.image?.close?.();
    resource.dispose();
  }
}

function start({ workspace, scenes, initial }) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio));
  renderer.setClearColor(0xe9edf1);
  const canvas = renderer.domElement;
  document.body.append(canvas);
  scenes.forEach((scene, index) =>
    select.add(new Option(scene.name, String(index))),
  );
  select.selectedIndex = initial;
  let camera, controls, scene, request;

  function render() {
    if (camera && scene) renderer.render(scene, camera);
  }
  function resize() {
    if (!innerWidth || !innerHeight) return;
    renderer.setSize(innerWidth, innerHeight);
    if (!camera) return;
    const config = scenes[select.selectedIndex];
    const aspect = innerWidth / innerHeight;
    if (config.scale) {
      const half =
        (config.scale / Math.max(1, config.aspect)) *
        Math.max(aspect, config.aspect) *
        0.55;
      Object.assign(camera, {
        left: -half,
        right: half,
        top: half / aspect,
        bottom: -half / aspect,
      });
    } else {
      camera.aspect = aspect;
      camera.fov =
        (2 *
          Math.atan(
            Math.tan((config.fov * Math.PI) / 360) *
              Math.max(1, config.aspect / aspect),
          ) *
          180) /
        Math.PI;
    }
    camera.updateProjectionMatrix();
    render();
  }
  function reset() {
    const config = scenes[select.selectedIndex];
    controls?.dispose();
    camera = config.scale
      ? new THREE.OrthographicCamera()
      : new THREE.PerspectiveCamera();
    camera.near = 0.005;
    camera.far = 500;
    new THREE.Matrix4()
      .set(...config.matrix)
      .decompose(camera.position, camera.quaternion, camera.scale);
    const center = new THREE.Box3()
      .setFromObject(scene)
      .getCenter(new THREE.Vector3());
    const direction = camera.getWorldDirection(new THREE.Vector3());
    controls = new OrbitControls(camera, canvas);
    const distance = config.scale
      ? Math.max(0.1, center.sub(camera.position).dot(direction))
      : 2;
    controls.target.copy(camera.position).addScaledVector(direction, distance);
    controls.update();
    controls.addEventListener('change', render);
    resize();
  }
  async function load() {
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const config = scenes[select.selectedIndex];
    controls?.dispose();
    if (scene) dispose(scene);
    scene = camera = controls = null;
    renderer.clear();
    status.textContent = '불러오는 중…';
    try {
      const bytes = await download(workspace, config.id, signal);
      if (signal.aborted) return;
      const manager = new THREE.LoadingManager();
      manager.setURLModifier((url) => {
        if (!url.startsWith('blob:') && !url.startsWith('data:image/'))
          throw Error();
        return url;
      });
      const model = await new GLTFLoader(manager).parseAsync(bytes, '');
      if (signal.aborted) return dispose(model.scene);
      scene = model.scene;
      const light = new THREE.DirectionalLight(0xfff5ce, 2.1);
      light.position.set(4, 9, 3);
      scene.add(new THREE.HemisphereLight(0xffffff, 0xe6e0d9, 1.85), light);
      reset();
      status.textContent = '';
    } catch {
      if (!signal.aborted) status.textContent = '장면을 열 수 없습니다.';
    }
  }
  select.onchange = load;
  document.querySelector('button').onclick = () => (scene ? reset() : load());
  window.addEventListener('resize', resize);
  resize();
  load();
}

try {
  start(readManifest());
} catch {
  status.textContent = '장면을 열 수 없습니다.';
}
