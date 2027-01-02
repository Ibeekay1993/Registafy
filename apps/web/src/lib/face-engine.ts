// Self-hosted, $0/month browser face detection, liveness challenges & 128-d face matching.
// Uses @vladmandic/face-api quantized weights served directly from /models/ (strict CSP safe).
//
// Honest security note:
// Client-side checks deter casual impersonation (friends clocking in, blank walls, static photos)
// and produce real match scores + live challenges against the locked registration embedding.
// Determined attackers with modified browsers/virtual cameras require server-side PAD in Phase 3.

type FaceApiModule = typeof import('@vladmandic/face-api')

let faceApiPromise: Promise<FaceApiModule> | null = null
let modelsLoadedPromise: Promise<void> | null = null

export type LivenessChallenge = 'smile' | 'blink' | 'look_up'

export const CHALLENGE_LABEL: Record<LivenessChallenge, string> = {
  smile: 'Smile clearly',
  blink: 'Blink both eyes',
  look_up: 'Tilt head slightly up',
}

export function pickRandomChallenge(): LivenessChallenge {
  const options: LivenessChallenge[] = ['smile', 'blink', 'look_up']
  const idx = typeof crypto !== 'undefined' && crypto.getRandomValues
    ? crypto.getRandomValues(new Uint32Array(1))[0] % options.length
    : Math.floor(Math.random() * options.length)
  return options[idx]
}

export async function loadFaceEngine(): Promise<FaceApiModule> {
  if (!faceApiPromise) {
    faceApiPromise = import('@vladmandic/face-api')
  }
  const faceapi = await faceApiPromise
  if (!modelsLoadedPromise) {
    modelsLoadedPromise = (async () => {
      await Promise.all([
        faceapi.nets.tinyFaceDetector.loadFromUri('/models'),
        faceapi.nets.faceLandmark68TinyNet.loadFromUri('/models'),
        faceapi.nets.faceRecognitionNet.loadFromUri('/models'),
      ])
    })().catch(err => {
      modelsLoadedPromise = null
      throw err
    })
  }
  await modelsLoadedPromise
  return faceapi
}

export type FaceFrameAnalysis = {
  ok: boolean
  hint: string
  score: number
  eyesOpenRatio: number
  smileRatio: number
  headPitchRatio: number // lower = looking up
  centered: boolean
  goodSize: boolean
}

function dist(a: { x: number; y: number }, b: { x: number; y: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function eyeAspectRatio(pts: Array<{ x: number; y: number }>): number {
  if (pts.length < 6) return 0.3
  const v1 = dist(pts[1], pts[5])
  const v2 = dist(pts[2], pts[4])
  const h = dist(pts[0], pts[3])
  return h > 0 ? (v1 + v2) / (2 * h) : 0.3
}

export function evaluateMetrics(
  video: HTMLVideoElement,
  box: { x: number; y: number; width: number; height: number },
  score: number,
  landmarks: { getLeftEye: () => Array<{ x: number; y: number }>; getRightEye: () => Array<{ x: number; y: number }>; getMouth: () => Array<{ x: number; y: number }>; getNose: () => Array<{ x: number; y: number }>; getJawOutline: () => Array<{ x: number; y: number }> },
): FaceFrameAnalysis {
  const vw = video.videoWidth || 1
  const vh = video.videoHeight || 1
  const cx = (box.x + box.width / 2) / vw
  const cy = (box.y + box.height / 2) / vh
  const sizeRatio = box.height / vh

  const centered = Math.abs(cx - 0.5) < 0.22 && Math.abs(cy - 0.48) < 0.22
  const goodSize = sizeRatio >= 0.26 && sizeRatio <= 0.85

  const leftEar = eyeAspectRatio(landmarks.getLeftEye())
  const rightEar = eyeAspectRatio(landmarks.getRightEye())
  const eyesOpenRatio = (leftEar + rightEar) / 2

  const mouth = landmarks.getMouth()
  const mouthW = mouth.length >= 7 ? dist(mouth[0], mouth[6]) : 0
  const eyeOuterW = dist(landmarks.getLeftEye()[0], landmarks.getRightEye()[3]) || 1
  const smileRatio = mouthW / eyeOuterW

  const noseTip = landmarks.getNose()[3] ?? landmarks.getNose()[0]
  const jaw = landmarks.getJawOutline()
  const chinY = jaw[8]?.y ?? (box.y + box.height)
  const browY = (landmarks.getLeftEye()[0]?.y + landmarks.getRightEye()[3]?.y) / 2
  const totalFaceH = Math.max(1, chinY - browY)
  const headPitchRatio = (noseTip.y - browY) / totalFaceH

  let hint = 'Hold steady'
  if (score < 0.6) hint = 'Move into better light'
  else if (sizeRatio < 0.26) hint = 'Move closer to the camera'
  else if (sizeRatio > 0.85) hint = 'Move slightly back'
  else if (!centered) hint = 'Center your face inside the oval'

  return {
    ok: score >= 0.6 && centered && goodSize,
    hint,
    score,
    eyesOpenRatio,
    smileRatio,
    headPitchRatio,
    centered,
    goodSize,
  }
}

export async function detectSingleFaceWithLandmarks(
  faceapi: FaceApiModule,
  video: HTMLVideoElement,
) {
  const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 224, scoreThreshold: 0.5 })
  const res = await faceapi.detectAllFaces(video, opts).withFaceLandmarks(true)
  if (!res || res.length === 0) return { count: 0 as const, detection: null }
  if (res.length > 1) return { count: res.length, detection: null }
  return { count: 1 as const, detection: res[0] }
}

export async function extractFaceDescriptor(
  faceapi: FaceApiModule,
  source: HTMLVideoElement | HTMLCanvasElement,
): Promise<{ descriptor: number[]; score: number } | null> {
  const opts = new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.55 })
  const det = await faceapi.detectSingleFace(source, opts).withFaceLandmarks(true).withFaceDescriptor()
  if (!det) return null
  return {
    descriptor: Array.from(det.descriptor).map(v => Number(v.toFixed(6))),
    score: det.detection.score,
  }
}

export function compareFaceDescriptors(live: number[], enrolled: number[]): { matched: boolean; distance: number; similarity: number } {
  if (live.length !== 128 || enrolled.length !== 128) {
    return { matched: false, distance: 1, similarity: 0 }
  }
  let sq = 0
  for (let i = 0; i < 128; i++) {
    const d = live[i] - enrolled[i]
    sq += d * d
  }
  const distance = Math.sqrt(sq)
  // Standard dlib/face-api 128-d threshold: <= 0.54 is a strong same-person match.
  const matched = distance <= 0.54
  const similarity = Math.max(0, Math.min(1, Number((1 - distance / 1.2).toFixed(3))))
  return { matched, distance: Number(distance.toFixed(3)), similarity }
}
