import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV !== 'production';

// Content-Security-Policy. Next.js and next-themes rely on inline scripts, so
// 'unsafe-inline' is required for scripts without per-request nonces; the
// rest of the policy still blocks foreign scripts, framing, plugins, base-tag
// hijacking and any network access other than this origin.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'${isDev ? " 'unsafe-eval'" : ''}`,
  "style-src 'self' 'unsafe-inline'",
  // https://*.e2b.app: the Android device live view (MJPEG) from the owner's sandbox.
  "img-src 'self' data: blob: https://*.e2b.app",
  "font-src 'self' data:",
  // blob: lets PromptInput read attached files; ElevenLabs is called directly
  // from the browser with the user's own key.
  // https://*.e2b.app: taps and typing sent to the owner's Android device sandbox.
  // Knowledge base: embedding/OCR model files and the ONNX runtime WASM are
  // fetched from Hugging Face and jsDelivr unless NEXT_PUBLIC_KB_MODEL_BASE /
  // NEXT_PUBLIC_KB_ORT_WASM_BASE point at self-hosted copies. Document text
  // never goes to these hosts (downloads only).
  `connect-src 'self' blob: https://api.elevenlabs.io https://*.e2b.app https://huggingface.co https://*.huggingface.co https://*.hf.co https://cdn.jsdelivr.net${isDev ? ' ws: wss:' : ''}`,
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  // Live previews and desktop streams run on E2B sandbox hosts; 'self' keeps
  // the same-origin preview-frame and the SANDBOX_MOCK pages working.
  "frame-src 'self' https://*.e2b.app",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(isDev ? [] : ['upgrade-insecure-requests']),
].join('; ');

const nextConfig: NextConfig = {
  // Production optimizations
  compress: true,
  poweredByHeader: false,
  // Keep the dev-only indicator away from the sidebar footer controls.
  devIndicators: { position: 'bottom-right' },
  // Security headers
  async headers() {
    return [
      {
        // Every route except the sandboxed coding-agent preview document
        // (app/preview-frame/route.ts) and the SANDBOX_MOCK stand-in pages
        // (app/sandbox-mock/*), which send their own CSP and must be
        // frameable by this origin.
        source: '/((?!preview-frame$|sandbox-mock/).*)',
        headers: [
          {
            key: 'Content-Security-Policy',
            value: csp
          },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload'
          },
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin'
          },
          {
            key: 'X-Frame-Options',
            value: 'DENY'
          },
          {
            key: 'X-Content-Type-Options',
            value: 'nosniff'
          },
          {
            key: 'Referrer-Policy',
            value: 'strict-origin-when-cross-origin'
          },
          {
            key: 'X-DNS-Prefetch-Control',
            value: 'on'
          },
          {
            key: 'Permissions-Policy',
            value: 'camera=(), microphone=(self), geolocation=(), browsing-topics=()'
          }
        ]
      }
    ]
  },
  
  // Image optimization
  images: {
    formats: ['image/webp', 'image/avif'],
  },
  
  // Bundle optimization
  experimental: {
    optimizePackageImports: ['lucide-react'],
  },
  
  // Output configuration removed for Vercel compatibility
};

export default nextConfig;
