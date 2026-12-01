import { isCanonicalProductionEnv } from './src/lib/app-env.js';

/** @type {import('next').NextConfig} */
const nextConfig = {
  async headers() {
    if (isCanonicalProductionEnv()) {
      return [];
    }
    return [
      {
        source: '/:path*',
        headers: [
          {
            key: 'X-Robots-Tag',
            value: 'noindex, nofollow, noarchive',
          },
        ],
      },
    ];
  },
};

export default nextConfig;
