/**
 * Utilitário puro para encerramento imediato de streams da câmera.
 * Garante chamada de stop() em todas as tracks (vídeo e áudio) e limpeza do <video>.
 */
export function releaseCameraStream(
  stream: MediaStream | null,
  videoEl?: HTMLVideoElement | null
): number {
  let stoppedCount = 0;
  if (stream) {
    const tracks = stream.getTracks();
    for (const track of tracks) {
      try {
        track.stop();
        stoppedCount += 1;
      } catch {
        // Ignora falha ao parar track individual
      }
    }
  }

  if (videoEl) {
    try {
      videoEl.pause();
      videoEl.srcObject = null;
      if (typeof videoEl.removeAttribute === 'function') {
        videoEl.removeAttribute('src');
      }
    } catch {
      // Ignora erro ao limpar vídeo
    }
  }

  return stoppedCount;
}
