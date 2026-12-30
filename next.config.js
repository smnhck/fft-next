/** @type {import('next').NextConfig} */
const nextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'images.ctfassets.net',
        port: '',
        pathname: '/**',
      },
      {
        protocol: 'https',
        hostname: 'franzis-fabelhafte-toertchen.de',
        port: '',
        pathname: '/storage/**',
      },
      {
        protocol: 'https',
        hostname: 'res.cloudinary.com',
        port: '',
        pathname: '/**',
      },
    ],
  },
  async redirects() {
    return [
      // Old category pages → new /stoebern/[category] routes
      { source: '/torten-und-toertchen', destination: '/stoebern/torten-und-toertchen', permanent: true },
      { source: '/hochzeitstorten', destination: '/stoebern/hochzeitstorten', permanent: true },
      { source: '/flaumiges-hefegebaeck', destination: '/stoebern/flaumiges-hefegebaeck', permanent: true },
      { source: '/kuchen-und-muffins', destination: '/stoebern/kuchen-und-muffins', permanent: true },
      { source: '/kuchen-muffins-und-cupcakes', destination: '/stoebern/kuchen-und-muffins', permanent: true },
      { source: '/cake-pops', destination: '/stoebern/cake-pops', permanent: true },
      // Removed categories
      { source: '/eiscremes-und-desserts', destination: '/stoebern', permanent: true },
      { source: '/plaetzchen-kekse-und-kleingebaeck', destination: '/stoebern', permanent: true },
      { source: '/plaetzchen-kekse-und-co', destination: '/stoebern', permanent: true },
      { source: '/stoebern/plaetzchen-kekse-und-kleingebaeck', destination: '/stoebern', permanent: true },
      // Old cake detail paths (/toertchen/:slug) are handled in app/toertchen/[slug]
    ]
  },
}

module.exports = nextConfig
