import * as THREE from 'three';
import { state } from '@/core/store';

export interface RenderBundle {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
}

/**
 * Creates the WebGL renderer, scene and main camera with the colour pipeline
 * the rest of the game assumes: linear-sRGB working space, ACES tonemapping,
 * physically-correct lighting units.
 */
export function createRenderer(mount: HTMLElement): RenderBundle {
  const canvas = document.createElement('canvas');
  mount.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false, // SMAA is applied in the post chain instead
    alpha: false,
    powerPreference: 'high-performance',
    stencil: false,
    depth: true,
    logarithmicDepthBuffer: false,
  });

  renderer.setSize(window.innerWidth, window.innerHeight, false);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, state.quality.pixelRatioCap));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = state.quality.shadows;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.info.autoReset = true;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x05060f);

  const camera = new THREE.PerspectiveCamera(
    52,
    window.innerWidth / window.innerHeight,
    0.5,
    6000,
  );
  camera.position.set(70, 55, 90);
  camera.lookAt(0, 0, 0);

  return { renderer, scene, camera };
}
