import StandaloneShell from '@/components/StandaloneShell';

export const metadata = {
  title: process.env.NEXT_PUBLIC_STUDIO_NAME || 'TomaClip',
};

export default function StudioPage() {
  return <StandaloneShell />;
}
