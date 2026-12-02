export const metadata = {
  title: 'Back2Me Global — Lost & Found Tag',
  description:
    'Help return a lost item or loved one safely and anonymously with Back2Me Global.',
  robots: {
    index: false,
    follow: false,
    nocache: true,
    noarchive: true,
    googleBot: {
      index: false,
      follow: false,
      noimageindex: true,
    },
  },
  openGraph: {
    title: 'Back2Me Global — Lost & Found Tag',
    description:
      'Help return a lost item or loved one safely and anonymously with Back2Me Global.',
    type: 'website',
    images: [],
  },
  twitter: {
    card: 'summary',
    title: 'Back2Me Global — Lost & Found Tag',
    description:
      'Help return a lost item or loved one safely and anonymously with Back2Me Global.',
    images: [],
  },
};

export default function ScanLayout({ children }) {
  return children;
}
