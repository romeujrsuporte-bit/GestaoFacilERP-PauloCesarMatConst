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
} from 'lucide-react';
import { BrowserMultiFormatReader, IScannerControls } from '@zxing/browser';
import { BarcodeFormat, DecodeHintType } from '@zxing/library';

export interface CameraScanResult {
  rawValue: string;
  format: string;
  engine: 'native-barcode-detector' | 'zxing-browser';
}

interface CameraBarcodeScannerProps {
  active: boolean;
  paused?: boolean;
  onActiveChange: (active: boolean) => void;
  onDetected: (result: CameraScanResult) => void;
  cooldownMs?: number;
}

interface NativeBarcodeDetection {
  rawValue?: string;
  format?: string;
}

interface NativeBarcodeDetectorConstructor {
  new (options?: { formats?: string[] }): {
    detect(source: HTMLVideoElement): Promise<NativeBarcodeDetection[]>;
  };
  getSupportedFormats?: () => Promise<string[]>;
}

const NATIVE_TARGET_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];

const ZXING_FORMAT_LABELS: Record<number, string> = {
  [BarcodeFormat.EAN_13]: 'ean_13',
  [BarcodeFormat.EAN_8]: 'ean_8',
  [BarcodeFormat.UPC_A]: 'upc_a',
  [BarcodeFormat.UPC_E]: 'upc_e',
  [BarcodeFormat.CODE_128]: 'code_128',
};

function playConfirmationBeep() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1046.5, ctx.currentTime); // C6 limpo
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.14);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.15);
    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 250);
  } catch {
    // Áudio bloqueado ou indisponível no navegador
  }
}

export const CameraBarcodeScanner: React.FC<CameraBarcodeScannerProps> = ({
  active,
  paused = false,
  onActiveChange,
  onDetected,
  cooldownMs = 2500,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const zxingControlsRef = useRef<IScannerControls | null>(null);
  const rafRef = useRef<number | null>(null);
  const mountedRef = useRef<boolean>(true);
  const pausedRef = useRef<boolean>(paused);
  const onDetectedRef = useRef(onDetected);
  const lastReadRef = useRef<{ value: string; timestamp: number }>({ value: '', timestamp: 0 });
  const soundEnabledRef = useRef<boolean>(true);

  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isInitializing, setIsInitializing] = useState<boolean>(false);
  const [engineLabel, setEngineLabel] = useState<string>('');
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [torchSupported, setTorchSupported] = useState<boolean>(false);
  const [torchOn, setTorchOn] = useState<boolean>(false);
  const [soundEnabled, setSoundEnabled] = useState<boolean>(true);
  const [flashSuccess, setFlashSuccess] = useState<boolean>(false);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    onDetectedRef.current = onDetected;
  }, [onDetected]);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
  }, [soundEnabled]);

  const stopCameraResources = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }

    if (zxingControlsRef.current) {
      try {
        zxingControlsRef.current.stop();
      } catch {
        // Ignora erro ao encerrar ZXing já parado
      }
      zxingControlsRef.current = null;
    }

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // Ignora falha ao parar track
        }
      });
      streamRef.current = null;
    }

    if (videoRef.current) {
      try {
        videoRef.current.pause();
        videoRef.current.srcObject = null;
      } catch {
        // Ignora erro ao limpar vídeo
      }
    }

    setTorchOn(false);
    setTorchSupported(false);
    setIsInitializing(false);
  }, []);

  const handleRawDetection = useCallback(
    (rawValue: string, format: string, engine: CameraScanResult['engine']) => {
      if (pausedRef.current) return;
      const cleaned = rawValue.replace(/[\u0000-\u001F\u007F\u200B-\u200D\uFEFF]/g, '').trim();
      if (!cleaned) return;

      const now = Date.now();
      const last = lastReadRef.current;
      // Evita leituras duplicadas consecutivas do mesmo código
      if (last.value === cleaned && now - last.timestamp < cooldownMs) {
        return;
      }

      lastReadRef.current = { value: cleaned, timestamp: now };

      if (soundEnabledRef.current) {
        playConfirmationBeep();
      }
      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
        try {
          navigator.vibrate(60);
        } catch {
          // Vibração indisponível
        }
      }

      setFlashSuccess(true);
      window.setTimeout(() => {
        if (mountedRef.current) setFlashSuccess(false);
      }, 380);

      onDetectedRef.current({ rawValue: cleaned, format, engine });
    },
    [cooldownMs]
  );

  const toggleTorch = async () => {
    const stream = streamRef.current;
    if (!stream) return;
    const track = stream.getVideoTracks()[0];
    if (!track) return;

    const nextTorch = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: nextTorch } as MediaTrackConstraintSet],
      });
      setTorchOn(nextTorch);
    } catch {
      setTorchSupported(false);
    }
  };

  const handleSwitchCamera = () => {
    if (devices.length < 2) return;
    const currentIdx = devices.findIndex((d) => d.deviceId === selectedDeviceId);
    const nextIdx = (currentIdx + 1) % devices.length;
    setSelectedDeviceId(devices[nextIdx].deviceId);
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
      setCameraError(null);
      setIsInitializing(true);

      if (typeof navigator === 'undefined' || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        setIsInitializing(false);
        setCameraError(
          'A câmera não está disponível neste navegador ou exige conexão segura (HTTPS). Utilize o Leitor Externo ou Digitação Manual.'
        );
        return;
      }

      try {
        const videoConstraints: MediaTrackConstraints = selectedDeviceId
          ? {
              deviceId: { exact: selectedDeviceId },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            }
          : {
              facingMode: { ideal: 'environment' },
              width: { ideal: 1280 },
              height: { ideal: 720 },
            };

        const stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false,
        });

        if (cancelled || !mountedRef.current) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }

        streamRef.current = stream;

        // Lista câmeras disponíveis após concessão de permissão
        try {
          const allDevices = await navigator.mediaDevices.enumerateDevices();
          const videoInputs = allDevices.filter((d) => d.kind === 'videoinput');
          if (!cancelled && mountedRef.current) {
            setDevices(videoInputs);
            const activeTrack = stream.getVideoTracks()[0];
            const activeDeviceId = activeTrack?.getSettings?.().deviceId;
            if (activeDeviceId && !selectedDeviceId) {
              setSelectedDeviceId(activeDeviceId);
            }
            const caps = activeTrack?.getCapabilities?.() as MediaTrackCapabilities & { torch?: boolean };
            setTorchSupported(Boolean(caps?.torch));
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
        await videoEl.play();

        if (cancelled || !mountedRef.current) return;

        // 1. Tenta motor nativo hardware-accelerated (Android Chrome / ML Kit BarcodeDetector)
        const NativeDetector = (window as unknown as { BarcodeDetector?: NativeBarcodeDetectorConstructor })
          .BarcodeDetector;

        let useNative = false;
        let supportedNativeFormats: string[] = [];

        if (NativeDetector) {
          try {
            if (typeof NativeDetector.getSupportedFormats === 'function') {
              const supported = await NativeDetector.getSupportedFormats();
              supportedNativeFormats = NATIVE_TARGET_FORMATS.filter((f) => supported.includes(f));
              useNative = supportedNativeFormats.length >= 4;
            } else {
              supportedNativeFormats = NATIVE_TARGET_FORMATS;
              useNative = true;
            }
          } catch {
            useNative = false;
          }
        }

        if (cancelled || !mountedRef.current) return;

        if (useNative && NativeDetector) {
          const detector = new NativeDetector({ formats: supportedNativeFormats });
          setEngineLabel('Leitura nativa de alta velocidade (Android / Browser)');
          setIsInitializing(false);

          let lastFrameTime = 0;
          let busy = false;

          const scanLoop = (ts: number) => {
            if (cancelled || !mountedRef.current) return;
            rafRef.current = requestAnimationFrame(scanLoop);

            if (pausedRef.current || busy || ts - lastFrameTime < 90) return;
            if (!videoEl || videoEl.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;

            lastFrameTime = ts;
            busy = true;
            detector
              .detect(videoEl)
              .then((barcodes) => {
                if (cancelled || !mountedRef.current) return;
                if (barcodes && barcodes.length > 0) {
                  const first = barcodes.find((b) => b.rawValue && b.rawValue.trim().length >= 3);
                  if (first?.rawValue) {
                    handleRawDetection(
                      first.rawValue,
                      first.format || 'unknown',
                      'native-barcode-detector'
                    );
                  }
                }
              })
              .catch(() => {
                // Ignora frame transitório
              })
              .finally(() => {
                busy = false;
              });
          };

          rafRef.current = requestAnimationFrame(scanLoop);
          return;
        }

        // 2. Fallback universal multi-navegador via @zxing/browser + @zxing/library
        const hints = new Map();
        hints.set(DecodeHintType.POSSIBLE_FORMATS, [
          BarcodeFormat.EAN_13,
          BarcodeFormat.EAN_8,
          BarcodeFormat.UPC_A,
          BarcodeFormat.UPC_E,
          BarcodeFormat.CODE_128,
        ]);
        hints.set(DecodeHintType.TRY_HARDER, true);

        const reader = new BrowserMultiFormatReader(hints, {
          delayBetweenScanAttempts: 110,
          delayBetweenScanSuccess: 500,
        });

        setEngineLabel('Leitura universal ZXing (EAN-13, EAN-8, UPC, Code 128)');
        setIsInitializing(false);

        const controls = await reader.decodeFromStream(stream, videoEl, (result) => {
          if (cancelled || !mountedRef.current) return;
          if (result) {
            const text = result.getText();
            const fmtNum = result.getBarcodeFormat();
            const fmtLabel = ZXING_FORMAT_LABELS[fmtNum] || 'code_128';
            handleRawDetection(text, fmtLabel, 'zxing-browser');
          }
        });

        if (cancelled || !mountedRef.current) {
          controls.stop();
          return;
        }

        zxingControlsRef.current = controls;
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
  }, [active, selectedDeviceId, handleRawDetection, stopCameraResources]);

  if (!active) {
    return (
      <div className="rounded-xl border border-slate-200 bg-slate-50 p-5 text-center">
        <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700">
          <ScanBarcode size={24} />
        </div>
        <p className="text-sm font-semibold text-slate-800">
          Câmera do dispositivo pronta para leitura
        </p>
        <p className="mt-1 text-xs text-slate-500">
          Compatível com EAN-13, EAN-8, UPC-A, UPC-E e Code 128.
        </p>
        <button
          type="button"
          onClick={() => onActiveChange(true)}
          className="mt-4 inline-flex min-h-[48px] w-full sm:w-auto items-center justify-center gap-2 rounded-xl bg-emerald-600 px-6 py-3 text-sm font-bold text-white shadow-xs transition-colors hover:bg-emerald-700 active:scale-[0.99] cursor-pointer"
        >
          <Camera size={18} />
          Abrir Câmera para Ler Código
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
          className="h-64 sm:h-72 w-full object-cover"
        />

        {/* Mira de enquadramento para códigos de barras 1D */}
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6">
          <div
            className={`relative h-28 sm:h-32 w-full max-w-[320px] rounded-xl border-2 transition-colors duration-200 ${
              flashSuccess
                ? 'border-emerald-400 bg-emerald-500/15'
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
          </div>

          <div className="mt-3 rounded-lg bg-slate-950/80 px-3 py-1.5 text-center backdrop-blur-xs">
            <p className="text-xs font-semibold text-white">
              {isInitializing
                ? 'Iniciando câmera traseira...'
                : paused
                ? 'Leitura pausada — confira o código capturado abaixo'
                : 'Centralize o código de barras na linha verde'}
            </p>
          </div>
        </div>

        {/* Controles rápidos sobre o vídeo (Flash, Trocar Câmera, Áudio) */}
        <div className="absolute top-3 right-3 flex items-center gap-2">
          {torchSupported && (
            <button
              type="button"
              onClick={toggleTorch}
              aria-label={torchOn ? 'Desligar lanterna' : 'Ligar lanterna'}
              className={`flex h-11 w-11 items-center justify-center rounded-xl backdrop-blur-xs transition-colors cursor-pointer ${
                torchOn
                  ? 'bg-amber-400 text-slate-950'
                  : 'bg-slate-950/70 text-white hover:bg-slate-900'
              }`}
              title={torchOn ? 'Desligar lanterna' : 'Ligar lanterna'}
            >
              {torchOn ? <FlashlightOff size={18} /> : <Flashlight size={18} />}
            </button>
          )}
          {devices.length > 1 && (
            <button
              type="button"
              onClick={handleSwitchCamera}
              aria-label="Alternar câmera"
              className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-950/70 text-white backdrop-blur-xs transition-colors hover:bg-slate-900 cursor-pointer"
              title="Alternar câmera"
            >
              <RefreshCw size={18} />
            </button>
          )}
          <button
            type="button"
            onClick={() => setSoundEnabled((prev) => !prev)}
            aria-label={soundEnabled ? 'Silenciar bipe' : 'Ativar bipe'}
            className="flex h-11 w-11 items-center justify-center rounded-xl bg-slate-950/70 text-white backdrop-blur-xs transition-colors hover:bg-slate-900 cursor-pointer"
            title={soundEnabled ? 'Silenciar bipe' : 'Ativar bipe'}
          >
            {soundEnabled ? <Volume2 size={18} /> : <VolumeX size={18} />}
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
          {engineLabel || 'Formatos: EAN-13 · EAN-8 · UPC-A · UPC-E · Code 128'}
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
