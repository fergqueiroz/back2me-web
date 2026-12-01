import { isCanonicalProductionEnv } from '@/lib/app-env';

export default function robots() {
  if (!isCanonicalProductionEnv()) {
    return {
      rules: {
        userAgent: '*',
        disallow: '/',
      },
    };
  }

  return {
    rules: {
      userAgent: '*',
      allow: '/',
      disallow: ['/admin/', '/dashboard/', '/api/'],
    },
  };
}
