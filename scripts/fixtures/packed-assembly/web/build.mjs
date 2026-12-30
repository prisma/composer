import nextjs from '@prisma/composer/nextjs';

export default nextjs({ module: new URL('./service.ts', import.meta.url).href, appDir: '.' });
