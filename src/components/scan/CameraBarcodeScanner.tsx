import React, { useEffect, useRef, useState, useCallback } from 'react';
import {
  Camera,
  CameraOff,
  Flashlight,
  FlashlightOff,
  RefreshCw,
  Volume2,
  VolumeX,
  AlertTriangle,
  ScanBarcode,
  ZoomIn,
  Focus,
} from 'lucide-react';
import {
  createOptionalNativeDetector,
  decodeCanvasWithNativeDetector,
  decodeImageData,
  DecoderEngineId,
  ensureZXingWasmReady,
  NativeBarcodeDetectorInstance,
  NormalizedScannerFormat,
} from '../../services/barcodeDecoderEngine';
import { normalizeBarcodeInput } from '../../services/barcodeScanService';
import { releaseCameraStream } from './cameraStreamCleanup';

export { releaseCameraStream };

export interface CameraScanResult {
  rawValue: string;
  format: NormalizedScannerFormat;
  engine: DecoderEngineId;
}

interface CameraBarcodeScannerProps {
  active: boolean;
  paused?: boolean;
  stopOnDetect?: boolean;
  onActiveChange: (active: boolean) => void;
  onDetected: (result: CameraScanResult) => void;
  cooldownMs?: number;
  idleTitle?: string;
  idleSubtitle?: string;
  openButtonLabel?: string;
}

interface ExtendedMediaTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  focusMode?: string[];
  exposureMode?: string[];
  whiteBalanceMode?: string[];
  zoom?: { min: number; max: number; step?: number };
}

interface ExtendedMediaTrackConstraintSet extends MediaTrackConstraintSet {
  torch?: boolean;
  focusMode?: string;
  exposureMode?: string;
  whiteBalanceMode?: string;
  zoom?: number;
}

const FORMAT_DISPLAY_LABELS: Record<NormalizedScannerFormat, string> = {
  ean_13: 'EAN-13',
  ean_8: 'EAN-8',
  upc_a: 'UPC-A',
  upc_e: 'UPC-E',
  code_128: 'Code 128',
  code_39: 'Code 39',
  itf: 'ITF',
};

let sharedAudioContext: AudioContext | null = null;

function unlockAudioContext() {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
      sharedAudioContext = new AudioCtx();
    }
    if (sharedAudioContext.state === 'suspended') {
      sharedAudioContext.resume().catch(() => {});
    }
  } catch {
    // Áudio indisponível
  }
}

function playConfirmationBeep() {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    if (!sharedAudioContext || sharedAudioContext.state === 'closed') {
      sharedAudioContext = new AudioCtx();
    }
    const ctx = sharedAudioContext;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }

    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1174.66, now); // D6 nítido
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime(0.11, now + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.17);
  } catch {
    // Áudio bloqueado ou indisponível no navegador
  }
}

/**
 * Ordena câmeras priorizando a lente traseira principal (evitando ultrawide/macro/frontal como padrão)
 * para o botão de alternância de câmeras.
 */
function sortVideoDevicesForMobile(videoInputs: MediaDeviceInfo[]): MediaDeviceInfo[] {
  const score = (label: string) => {
    const l = label.toLowerCase();
    let pts = 0;
    if (/back|rear|traseira|environment|world/.test(l)) pts += 100;
    if (/main|principal|wide|0\b/.test(l) && !/ultra|macro|tele|depth/.test(l)) pts += 25;
    if (/ultra|macro|depth|tof/.test(l)) pts -= 20;
    if (/front|frontal|user|selfie/.test(l)) pts -= 80;
    return pts;
  };

  return [...videoInputs].sort((a, b) => score(b.label || '') - score(a.label || ''));
}

/**
 * Aguarda o elemento `<video>` ter metadados e dimensões reais (`videoWidth > 0`)
 * antes de iniciar o loop de captura de quadros.
 */
function waitForVideoReady(videoEl: HTMLVideoElement, timeoutMs: number = 4500): Promise<boolean> {
  if (
    videoEl.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
    videoEl.videoWidth > 0 &&
    videoEl.videoHeight > 0
  ) {
    return Promise.resolve(true);
  }

  return new Promise((resolve) => {
    let settled = false;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      videoEl.removeEventListener('loadedmetadata', onReady);
      videoEl.removeEventListener('loadeddata', onReady);
      videoEl.removeEventListener('canplay', onReady);
      videoEl.removeEventListener('playing', onReady);
      resolve(ok);
    };

    const onReady = () => {
      if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
        finish(true);
      }
    };

    const timer = window.setTimeout(() => {
      finish(videoEl.videoWidth > 0 && videoEl.videoHeight > 0);
    }, timeoutMs);

    videoEl.addEventListener('loadedmetadata', onReady);
    videoEl.addEventListener('loadeddata', onReady);
    videoEl.addEventListener('canplay', onReady);
    videoEl.addEventListener('playing', onReady);
  });
}

/**
 * Abre a câmera traseira com fallback progressivo de constraints para máxima
 * compatibilidade entre celulares Android, iOS e webcams desktop.
 */
async function acquireCameraStream(requestedDeviceId: string | null): Promise<MediaStream> {
  if (requestedDeviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: {
          deviceId: { exact: requestedDeviceId },
          width: { ideal: 1920, min: 640 },
          height: { ideal: 1080, min: 480 },
        },
        audio: false,
      });
    } catch {
      return await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: requestedDeviceId } },
        audio: false,
      });
    }
  }

  const attempts: MediaStreamConstraints[] = [
    // 1. Prioriza câmera traseira em Full HD (nitidez superior para EAN-13 / EAN-8 pequenos)
    {
      video: {
        facingMode: { exact: 'environment' },
        width: { ideal: 1920, min: 640 },
        height: { ideal: 1080, min: 480 },
      },
      audio: false,
    },
    // 2. Câmera traseira preferencial em HD (funciona também em notebooks/desktops com 1 câmera)
    {
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280, min: 640 },
        height: { ideal: 720, min: 480 },
      },
      audio: false,
    },
    // 3. Fallback universal sem restrição de resolução
    {
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    },
    // 4. Último recurso: qualquer câmera disponível
    {
      video: true,
      audio: false,
    },
  ];

  let lastError: unknown = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastError = err;
      const errName = err instanceof Error ? err.name : '';
      // Se o usuário negou permissão ou não há câmera física, não adianta tentar outros constraints
      if (
        errName === 'NotAllowedError' ||
        errName === 'PermissionDeniedError' ||
        errName === 'NotFoundError' ||
        errName === 'DevicesNotFoundError' ||
        errName === 'NotReadableError' ||
        errName === 'TrackStartError'
      ) {
        throw err;
      }
    }
  }

  throw lastError || new Error('Não foi possível acessar a câmera do dispositivo.');
}

/**
 * Calcula a região de recorte (ROI) no espaço real do vídeo que corresponde à
 * área central visível dentro do elemento `<video className="object-cover">`.
 */
function computeScanCropRect(
  videoEl: HTMLVideoElement,
  useFullVisibleFrame: boolean
): { sx: number; sy: number; sw: number; sh: number; dw: number; dh: number } {
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const cw = videoEl.clientWidth || vw;
  const ch = videoEl.clientHeight || vh;

  // Mapeia o corte real aplicado por CSS object-cover
  const videoAspect = vw / vh;
  const boxAspect = cw / ch;

  let visW = vw;
  let visH = vh;
  let visX = 0;
  let visY = 0;

  if (videoAspect > boxAspect) {
    visW = Math.round(vh * boxAspect);
    visX = Math.round((vw - visW) / 2);
  } else if (videoAspect < boxAspect) {
    visH = Math.round(vw / boxAspect);
    visY = Math.round((vh - visH) / 2);
  }

  let sx = visX;
  let sy = visY;
  let sw = visW;
  let sh = visH;

  if (!useFullVisibleFrame) {
    // Faixa central ampla (92% largura x 58% altura da janela visível) alinhada com a mira verde
    const cropW = Math.max(120, Math.round(visW * 0.92));
    const cropH = Math.max(90, Math.round(visH * 0.58));
    sx = Math.max(0, Math.round(visX + (visW - cropW) / 2));
    sy = Math.max(0, Math.round(visY + (visH - cropH) / 2));
    sw = Math.min(vw - sx, cropW);
    sh = Math.min(vh - sy, cropH);
  }

  // Limita largura máxima de processamento para equilibrar nitidez de barras estreitas e FPS suave
  const maxDim = useFullVisibleFrame ? 960 : 1024;
  const scale = Math.min(1, maxDim / Math.max(sw, sh));
  const dw = Math.max(64, Math.round(sw * scale));
  const dh = Math.max(64, Math.round(sh * scale));

  return { sx, sy, sw, sh, dw, dh };
}

export const CameraBarcodeScanner: React.FC<CameraBarcodeScannerProps> = ({
  active,
  paused = false,
  stopOnDetect = true,
  onActiveChange,
  onDetected,
  cooldownMs = 2500,
  idleTitle = 'Câmera do dispositivo pronta para leitura',
  idleSubtitle = 'Compatível com EAN-13, EAN-8, UPC-A, UPC-E, Code 128, Code 39 e ITF.',
  openButtonLabel = 'Abrir Câmera para Ler Código',
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const scanTimerRef = useRef<number | null>(null);
  const hintTimerRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);
  const pausedRef = useRef<boolean>(paused);
  const stopOnDetectRef = useRef<boolean>(stopOnDetect);
  const sessionCancelledRef = useRef<boolean>(false);
  const captureLockedRef = useRef<boolean>(false);
  const onDetectedRef = useRef(onDetected);
  const onActiveChangeRef = useRef(onActiveChange);
  const lastReadRef = useRef<{ value: string; timestamp: number }>({ value: '', timestamp: 0 });
  const soundEnabledRef = useRef<boolean>(true);
  // Armazena o deviceId ativo em ref para NUNCA disparar reinicialização duplicada da câmera
  const activeDeviceIdRef = useRef<string>('');
  const zoomCapsRef = useRef<{ min: number; max: number } | null>(null);

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState<boolean>(false);
  const [engineLabel, setEngineLabel] = useState<string>('');
  const [resolutionLabel, setResolutionLabel] = useState<string>('');
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  // Somente alterado quando o usuário clica explicitamente em "Alternar câmera"
  const [requestedDeviceId, setRequestedDeviceId] = useState<string | null>(null);
  const [torchSupported, setTorchSupported] = useState<boolean>(false);
  const [torchOn, setTorchOn] = useState<boolean>(false);
  const [zoomSupported, setZoomSupported] = useState<boolean>(false);
  const [zoomLevel, setZoomLevel] = useState<number>(1);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const [flashSuccess, setFlashSuccess] = useState<boolean>(false);
  const [lastRecognizedBadge, setLastRecognizedBadge] = useState<string | null>(null);
  const [showPositionHint, setShowPositionHint] = useState<boolean>(false);
  const [focusPulse, setFocusPulse] = useState<boolean>(false);

  useEffect(() => {
    pausedRef.current = paused;
    if (paused) {
      setShowPositionHint(false);
    }
  }, [paused]);

  useEffect(() => {
    stopOnDetectRef.current = stopOnDetect;
  }, [stopOnDetect]);

  useEffect(() => {
    onDetectedRef.current = onDetected;
  }, [onDetected]);

  useEffect(() => {
    onActiveChangeRef.current = onActiveChange;
  }, [onActiveChange]);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const stopCameraResources = useCallback(() => {
    sessionCancelledRef.current = true;

    if (scanTimerRef.current !== null) {
      window.clearTimeout(scanTimerRef.current);
      scanTimerRef.current = null;
    }

    if (hintTimerRef.current !== null) {
      window.clearTimeout(hintTimerRef.current);
      hintTimerRef.current = null;
    }

    releaseCameraStream(streamRef.current, videoRef.current);
    streamRef.current = null;

    zoomCapsRef.current = null;
    setTorchOn(false);
    setTorchSupported(false);
    setZoomSupported(false);
    setZoomLevel(1);
    setResolutionLabel('');
    setShowPositionHint(false);
    setIsInitializing(false);
  }, []);

  const handleRawDetection = useCallback(
    (rawValue: string, format: NormalizedScannerFormat, engine: DecoderEngineId): boolean => {
      if (pausedRef.current || captureLockedRef.current) return false;
      const cleaned = normalizeBarcodeInput(rawValue);
      if (!cleaned) return false;

      const now = Date.now();
      const last = lastReadRef.current;
      // Evita leituras duplicadas consecutivas da mesma etiqueta
      if (last.value === cleaned && now - last.timestamp < cooldownMs) {
        return false;
      }

      lastReadRef.current = { value: cleaned, timestamp: now };

      if (stopOnDetectRef.current) {
        // Trava imediatamente novas leituras e libera TODAS as tracks da câmera ANTES de avançar a tela
        captureLockedRef.current = true;
        sessionCancelledRef.current = true;
        stopCameraResources();
      }

      if (soundEnabledRef.current) {
        playConfirmationBeep();
      }
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(65);
        } catch {
          // Vibração indisponível
        }
      }

      setShowPositionHint(false);
      setFlashSuccess(true);
      setLastRecognizedBadge(`${FORMAT_DISPLAY_LABELS[format]}: ${cleaned}`);
      window.setTimeout(() => {
        if (mountedRef.current) setFlashSuccess(false);
      }, 450);
      window.setTimeout(() => {
        if (mountedRef.current) setLastRecognizedBadge(null);
      }, 2200);

      if (stopOnDetectRef.current) {
        onActiveChangeRef.current(false);
      }

      onDetectedRef.current({ rawValue: cleaned, format, engine });
      return true;
    },
    [cooldownMs, stopCameraResources]
  );

  const toggleTorch = async () => {
    const stream = streamRef.current;
    if (!stream) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;

    const nextTorch = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: nextTorch } as ExtendedMediaTrackConstraintSet],
      });
      setTorchOn(nextTorch);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleCycleZoom = async () => {
    const stream = streamRef.current;
    const caps = zoomCapsRef.current;
    if (!stream || !caps) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;

    const presets = [1, 1.5, 2].filter((z) => z >= caps.min && z <= caps.max);
    if (presets.length < 2) return;

    const currentIdx = presets.findIndex((z) => Math.abs(z - zoomLevel) < 0.15);
    const nextZoom = presets[(currentIdx + 1) % presets.length];

    try {
      await track.applyConstraints({
        advanced: [{ zoom: nextZoom } as ExtendedMediaTrackConstraintSet],
      });
      setZoomLevel(nextZoom);
    } catch {
      // Dispositivo não aplicou zoom dinamicamente
    }
  };

  const handleTapRefocus = async () => {
    const stream = streamRef.current;
    if (!stream) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;

    setFocusPulse(true);
    window.setTimeout(() => {
      if (mountedRef.current) setFocusPulse(false);
    }, 550);

    try {
      const caps = track.getCapabilities?.() as ExtendedMediaTrackCapabilities | undefined;
      const modes = caps?.focusMode || [];
      if (modes.includes('single-shot')) {
        await track.applyConstraints({
          advanced: [{ focusMode: 'single-shot' } as ExtendedMediaTrackConstraintSet],
        });
      }
      if (modes.includes('continuous')) {
        window.setTimeout(() => {
          if (!mountedRef.current || streamRef.current !== stream) return;
          track
            .applyConstraints({
              advanced: [{ focusMode: 'continuous' } as ExtendedMediaTrackConstraintSet],
            })
            .catch(() => {});
        }, 350);
      }
    } catch {
      // Dispositivo não expõe controle manual de foco via WebRTC
    }
  };

  const handleSwitchCamera = () => {
    if (devices.length < 2) return;
    const currentId = requestedDeviceId || activeDeviceIdRef.current;
    const currentIdx = devices.findIndex((d) => d.deviceId === currentId);
    const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % devices.length : 0;
    setRequestedDeviceId(devices[nextIdx].deviceId);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCameraResources();
    };
  }, [stopCameraResources]);

  useEffect(() => {
    if (!active) {
      stopCameraResources();
      setCameraError(null);
      return;
    }

    let cancelled = false;

    const startScanner = async () => {
      stopCameraResources();
      sessionCancelledRef.current = false;
      captureLockedRef.current = false;
      // Limpa histórico de cooldown ao abrir nova sessão (permite "Ler Novamente" imediato na mesma etiqueta)
      lastReadRef.current = { value: '', timestamp: 0 };
      setCameraError(null);
      setIsInitializing(true);

      // Verifica contexto seguro (HTTPS) exigido pelos navegadores móveis para getUserMedia
      if (typeof window !== 'undefined' && window.isSecureContext === false) {
        setIsInitializing(false);
        setCameraError(
          'A câmera exige acesso via HTTPS (conexão segura). Abra o sistema usando o endereço HTTPS ou utilize Leitor Externo / Digitação Manual.'
        );
        return;
      }

      if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setIsInitializing(false);
        setCameraError(
          'A câmera não está disponível neste navegador ou exige conexão segura (HTTPS). Utilize o Leitor Externo ou Digitação Manual.'
        );
        return;
      }

      try {
        // Inicia pré-carregamento do motor ZXing-C++ WASM em paralelo com a abertura da câmera
        const wasmReadyPromise = ensureZXingWasmReady();
        const nativeDetectorPromise = createOptionalNativeDetector();

        const stream = await acquireCameraStream(requestedDeviceId);

        if (cancelled || sessionCancelledRef.current || !mountedRef.current) {
          releaseCameraStream(stream);
          return;
        }

        streamRef.current = stream;
        const activeTrack = stream.getVideoTracks()[0];

        // Aplica foco contínuo, exposição contínua e balanço de branco automático quando suportado
        if (activeTrack) {
          const settings = activeTrack.getSettings?.();
          if (settings?.deviceId) {
            activeDeviceIdRef.current = settings.deviceId;
          }

          try {
            const caps = activeTrack.getCapabilities?.() as ExtendedMediaTrackCapabilities | undefined;
            setTorchSupported(Boolean(caps?.torch));

            if (caps?.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number' && caps.zoom.max >= 1.5) {
              zoomCapsRef.current = { min: caps.zoom.min, max: caps.zoom.max };
              setZoomSupported(true);
              setZoomLevel(1);
            } else {
              zoomCapsRef.current = null;
              setZoomSupported(false);
            }

            const advancedConstraints: ExtendedMediaTrackConstraintSet = {};
            if (caps?.focusMode?.includes('continuous')) {
              advancedConstraints.focusMode = 'continuous';
            }
            if (caps?.exposureMode?.includes('continuous')) {
              advancedConstraints.exposureMode = 'continuous';
            }
            if (caps?.whiteBalanceMode?.includes('continuous')) {
              advancedConstraints.whiteBalanceMode = 'continuous';
            }

            if (Object.keys(advancedConstraints).length > 0) {
              await activeTrack.applyConstraints({ advanced: [advancedConstraints] }).catch(() => {});
            }
          } catch {
            // Capabilities opcionais dependendo do navegador
          }
        }

        // Lista câmeras disponíveis após concessão de permissão (sem alterar requestedDeviceId!)
        try {
          const allDevices = await navigator.mediaDevices.enumerateDevices();
          const videoInputs = sortVideoDevicesForMobile(
            allDevices.filter((d) => d.kind === 'videoinput' && Boolean(d.deviceId))
          );
          if (!cancelled && mountedRef.current) {
            setDevices(videoInputs);
          }
        } catch {
          // Enumeração opcional
        }

        const videoEl = videoRef.current;
        if (!videoEl) {
          setIsInitializing(false);
          return;
        }

        videoEl.srcObject = stream;
        videoEl.setAttribute('playsinline', 'true');
        videoEl.muted = true;

        try {
          await videoEl.play();
        } catch {
          // Em alguns navegadores o autoplay via atributo já inicia o play
        }

        const hasVideoDimensions = await waitForVideoReady(videoEl, 4500);
        if (cancelled || sessionCancelledRef.current || !mountedRef.current) {
          stopCameraResources();
          return;
        }

        if (!hasVideoDimensions) {
          stopCameraResources();
          setCameraError(
            'A câmera abriu, mas não enviou imagem de vídeo. Toque em "Alternar câmera" ou feche outros aplicativos usando a câmera.'
          );
          return;
        }

        setResolutionLabel(`${videoEl.videoWidth}×${videoEl.videoHeight}`);

        const [wasmReady, nativeDetector] = await Promise.all([
          wasmReadyPromise,
          nativeDetectorPromise,
        ]);

        if (cancelled || sessionCancelledRef.current || !mountedRef.current) {
          stopCameraResources();
          return;
        }

        if (wasmReady && nativeDetector) {
          setEngineLabel('ZXing-C++ WASM + Nativo (EAN-13, EAN-8, UPC, Code 128, Code 39, ITF)');
        } else if (wasmReady) {
          setEngineLabel('ZXing-C++ WASM (EAN-13, EAN-8, UPC, Code 128, Code 39, ITF)');
        } else {
          setEngineLabel('ZXing JS Universal (EAN-13, EAN-8, UPC, Code 128, Code 39, ITF)');
        }

        setIsInitializing(false);

        // Prepara canvas reutilizável para recorte ROI e envio ao decodificador
        if (!canvasRef.current) {
          canvasRef.current = document.createElement('canvas');
        }
        const canvas = canvasRef.current;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          setCameraError('Não foi possível inicializar o buffer de leitura de imagem neste navegador.');
          return;
        }

        // Exibe orientação amigável se após 6 segundos ativos nenhum código for detectado
        const scheduleHint = () => {
          if (hintTimerRef.current !== null) window.clearTimeout(hintTimerRef.current);
          hintTimerRef.current = window.setTimeout(() => {
            if (!cancelled && mountedRef.current && !pausedRef.current) {
              setShowPositionHint(true);
            }
          }, 6000);
        };
        scheduleHint();

        let frameCounter = 0;
        let inFlight = false;
        let nativeDetectorInstance: NativeBarcodeDetectorInstance | null = nativeDetector;

        const runScanTick = async () => {
          if (cancelled || sessionCancelledRef.current || captureLockedRef.current || !mountedRef.current) {
            return;
          }

          if (
            pausedRef.current ||
            inFlight ||
            !videoEl ||
            videoEl.paused ||
            videoEl.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
            videoEl.videoWidth === 0 ||
            videoEl.videoHeight === 0
          ) {
            scanTimerRef.current = window.setTimeout(runScanTick, 140);
            return;
          }

          inFlight = true;
          const startedAt = performance.now();

          try {
            frameCounter += 1;
            // 3 em cada 4 quadros usam recorte central ROI (alta nitidez e velocidade);
            // 1 em cada 4 analisa o quadro visível completo (pega códigos fora do centro ou maiores).
            const useFullFrame = frameCounter % 4 === 0;
            const { sx, sy, sw, sh, dw, dh } = computeScanCropRect(videoEl, useFullFrame);

            if (canvas.width !== dw || canvas.height !== dh) {
              canvas.width = dw;
              canvas.height = dh;
            }

            ctx.drawImage(videoEl, sx, sy, sw, sh, 0, 0, dw, dh);
            const imageData = ctx.getImageData(0, 0, dw, dh);

            // Executa ZXing-C++ WASM (com fallback JS interno) e, em paralelo, BarcodeDetector nativo
            // sobre o mesmo canvas recortado. Se o nativo falhar ou retornar vazio, o WASM garante a leitura.
            const [wasmResult, nativeResult] = await Promise.all([
              decodeImageData(imageData),
              nativeDetectorInstance
                ? decodeCanvasWithNativeDetector(nativeDetectorInstance, canvas)
                : Promise.resolve(null),
            ]);

            if (cancelled || sessionCancelledRef.current || captureLockedRef.current || !mountedRef.current) {
              return;
            }

            const chosen = wasmResult || nativeResult;
            if (chosen) {
              const accepted = handleRawDetection(chosen.rawValue, chosen.format, chosen.engine);
              if (accepted && stopOnDetectRef.current) {
                cancelled = true;
                return;
              }
              if (accepted) {
                scheduleHint();
              }
            }
          } catch {
            // Desativa detector nativo apenas se ocorrer falha inesperada persistente; WASM continua ativo
            nativeDetectorInstance = null;
          } finally {
            inFlight = false;
          }

          if (!cancelled && !sessionCancelledRef.current && !captureLockedRef.current && mountedRef.current) {
            const elapsed = performance.now() - startedAt;
            // Mantém cadência fluida (~8–10 quadros/s) sem travar a UI do celular
            const nextDelay = Math.max(70, 120 - elapsed);
            scanTimerRef.current = window.setTimeout(runScanTick, nextDelay);
          }
        };

        scanTimerRef.current = window.setTimeout(runScanTick, 80);
      } catch (err) {
        if (cancelled || !mountedRef.current) return;
        stopCameraResources();
        const errName = err instanceof Error ? err.name : '';
        if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
          setCameraError(
            'Permissão da câmera negada. Libere o acesso à câmera nas configurações do navegador ou utilize Leitor Externo / Digitação Manual.'
          );
        } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
          setCameraError(
            'Nenhuma câmera foi localizada neste dispositivo. Você pode usar Leitor Externo (USB/Bluetooth) ou Digitação Manual.'
          );
        } else if (errName === 'NotReadableError' || errName === 'TrackStartError') {
          setCameraError(
            'A câmera está ocupada por outro aplicativo. Feche outros apps de câmera e tente novamente.'
          );
        } else {
          setCameraError(
            'Não foi possível iniciar a câmera neste dispositivo. Tente novamente ou use Leitor Externo / Digitação Manual.'
          );
        }
      }
    };

    startScanner();

    return () => {
      cancelled = true;
      stopCameraResources();
    };
  }, [active, requestedDeviceId, handleRawDetection, stopCameraResources]);

  if (!active) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-5 text-center">
        <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700">
          <ScanBarcode size={24} />
        </div>
        <p className="text-sm font-semibold text-slate-800">{idleTitle}</p>
        <p className="mt-1 text-xs text-slate-500">{idleSubtitle}</p>
        <button
          type="button"
          onClick={() => {
            unlockAudioContext();
            onActiveChange(true);
          }}
          className="mt-4 inline-flex min-h-[48px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 py-3 text-sm font-bold text-white shadow-xs transition-colors hover:bg-emerald-700 active:scale-[0.99] cursor-pointer"
        >
          <Camera size={18} />
          {openButtonLabel}
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="relative overflow-hidden rounded-2xl bg-slate-950 border border-slate-800">
        <video
          ref={videoRef}
          muted
          playsInline
          autoPlay
          onClick={handleTapRefocus}
          className="h-64 sm:h-72 w-full object-cover cursor-pointer"
        />

        {/* Mira de enquadramento centralizada para códigos de barras 1D */}
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-5">
          <div
            className={`relative h-28 sm:h-32 w-full max-w-[340px] rounded-xl border-2 transition-colors duration-200 ${
              flashSuccess
                ? 'border-emerald-400 bg-emerald-500/20'
                : focusPulse
                ? 'border-sky-400 bg-sky-500/10'
                : paused
                ? 'border-amber-400/90 bg-slate-950/35'
                : 'border-white/85 bg-transparent'
            }`}
          >
            {/* Cantos da mira */}
            <span className="absolute -top-0.5 -left-0.5 h-5 w-5 border-t-4 border-l-4 border-emerald-400 rounded-tl-md" />
            <span className="absolute -top-0.5 -right-0.5 h-5 w-5 border-t-4 border-r-4 border-emerald-400 rounded-tr-md" />
            <span className="absolute -bottom-0.5 -left-0.5 h-5 w-5 border-b-4 border-l-4 border-emerald-400 rounded-bl-md" />
            <span className="absolute -bottom-0.5 -right-0.5 h-5 w-5 border-b-4 border-r-4 border-emerald-400 rounded-br-md" />

            {/* Linha guia central horizontal */}
            {!paused && (
              <div className="absolute inset-x-3 top-1/2 -translate-y-1/2 h-0.5 bg-emerald-400/90 shadow-xs" />
            )}

            {/* Confirmação visual instantânea sobre a mira */}
            {lastRecognizedBadge && (
              <div className="absolute inset-x-2 bottom-2 flex justify-center">
                <span className="rounded-md bg-emerald-600 px-2.5 py-0.5 font-mono text-[11px] font-bold text-white shadow-sm tabular-nums">
                  {lastRecognizedBadge}
                </span>
              </div>
            )}
          </div>

          <div className="mt-3 rounded-lg bg-slate-950/80 px-3 py-1.5 text-center backdrop-blur-xs max-w-[92%]">
            <p className="text-xs font-semibold text-white">
              {isInitializing
                ? 'Iniciando câmera traseira e motor de leitura...'
                : paused
                ? 'Leitura pausada — confira o código capturado abaixo'
                : showPositionHint
                ? 'Dica: mantenha a 15–20 cm, toque no vídeo para focar ou ligue a lanterna'
                : 'Centralize o código de barras na linha verde (toque para refocar)'}
            </p>
          </div>
        </div>

        {/* Controles rápidos sobre o vídeo (Zoom, Foco, Lanterna, Trocar Câmera, Áudio) */}
        <div className="absolute top-3 right-3 flex items-center gap-1.5">
          {zoomSupported && (
            <button
              type="button"
              onClick={handleCycleZoom}
              aria-label={`Alternar zoom (${zoomLevel}x)`}
              className={`flex h-10 min-w-[44px] items-center justify-center gap-1 rounded-xl px-2 text-xs font-bold backdrop-blur-xs transition-colors cursor-pointer ${
                zoomLevel > 1
                  ? 'bg-emerald-500 text-slate-950'
                  : 'bg-slate-950/70 text-white hover:bg-slate-900'
              }`}
              title="Aproximar zoom da câmera para códigos pequenos"
            >
              <ZoomIn size={15} />
              <span>{zoomLevel}x</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleTapRefocus}
            aria-label="Refocar câmera"
            className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-950/70 text-white backdrop-blur-xs transition-colors hover:bg-slate-900 cursor-pointer"
            title="Refocar câmera"
          >
            <Focus size={17} />
          </button>
          {torchSupported && (
            <button
              type="button"
              onClick={toggleTorch}
              aria-label={torchOn ? 'Desligar lanterna' : 'Ligar lanterna'}
              className={`flex h-10 w-10 items-center justify-center rounded-xl backdrop-blur-xs transition-colors cursor-pointer ${
                torchOn
                  ? 'bg-amber-400 text-slate-950'
                  : 'bg-slate-950/70 text-white hover:bg-slate-900'
              }`}
              title={torchOn ? 'Desligar lanterna' : 'Ligar lanterna'}
            >
              {torchOn ? <FlashlightOff size={17} /> : <Flashlight size={17} />}
            </button>
          )}
          {devices.length > 1 && (
            <button
              type="button"
              onClick={handleSwitchCamera}
              aria-label="Alternar câmera"
              className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-950/70 text-white backdrop-blur-xs transition-colors hover:bg-slate-900 cursor-pointer"
              title="Alternar câmera"
            >
              <RefreshCw size={17} />
            </button>
          )}
          <button
            type="button"
            onClick={() => setSoundEnabled((prev) => !prev)}
            aria-label={soundEnabled ? 'Silenciar bipe' : 'Ativar bipe'}
            className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-950/70 text-white backdrop-blur-xs transition-colors hover:bg-slate-900 cursor-pointer"
            title={soundEnabled ? 'Silenciar bipe' : 'Ativar bipe'}
          >
            {soundEnabled ? <Volume2 size={17} /> : <VolumeX size={17} />}
          </button>
        </div>
      </div>

      {cameraError && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-rose-800">
          <AlertTriangle size={18} className="mt-0.5 shrink-0 text-rose-600" />
          <div className="text-xs leading-relaxed">
            <p className="font-bold">Não foi possível usar a câmera</p>
            <p className="mt-0.5">{cameraError}</p>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-slate-500">
          {engineLabel || 'Formatos: EAN-13 · EAN-8 · UPC-A · UPC-E · Code 128 · Code 39 · ITF'}
          {resolutionLabel ? ` · ${resolutionLabel}` : ''}
        </span>
        <button
          type="button"
          onClick={() => onActiveChange(false)}
          className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-bold text-slate-700 transition-colors hover:bg-slate-100 cursor-pointer"
        >
          <CameraOff size={16} />
          Encerrar Câmera
        </button>
      </div>
    </div>
  );
};
