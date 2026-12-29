// Browser entry for the vendored QR encoder (built into public/hangar-qrcode.js).
// Regenerate with: npx esbuild scripts/qr-entry.ts --bundle --minify --format=iife --outfile=public/hangar-qrcode.js
import QRCode from 'qrcode';
(window as unknown as { HangarQR: unknown }).HangarQR = {
    toCanvas(canvas: HTMLCanvasElement, text: string) {
        return QRCode.toCanvas(canvas, text, { width: 372, margin: 1, errorCorrectionLevel: 'M', color: { dark: '#171e23', light: '#ffffff' } });
    },
};
