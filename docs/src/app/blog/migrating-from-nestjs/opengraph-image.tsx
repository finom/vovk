import { ogImage, ogImageMetadata } from '@/og/og-card';

export const dynamic = 'force-static';

export const generateImageMetadata = () => ogImageMetadata('/blog/migrating-from-nestjs');

export default function Image() {
  return ogImage('/blog/migrating-from-nestjs');
}
