const { PHASE_DEVELOPMENT_SERVER } = require('next/constants');

/** @returns {import('next').NextConfig} */
module.exports = (phase) => ({
  reactStrictMode: true,

  // 環境変数
  // 未設定時は空文字（=同一オリジンの相対 /api を使う）。localhost を焼き込まない。
  env: {
    NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL || '',
  },

  ...(phase === PHASE_DEVELOPMENT_SERVER
    ? {
        // 開発時だけ /api を転送する。本番は worker/index.ts が受ける。
        rewrites: async () => ({
          beforeFiles: [
            {
              source: '/api/:path*',
              destination: `${process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8000'}/api/:path*`,
            },
          ],
        }),
      }
    : {
        // 全画面を完成済みファイルとして out/ に書き出す。
        // 応答ヘッダーは public/_headers で付ける。
        output: 'export',
      }),
});
