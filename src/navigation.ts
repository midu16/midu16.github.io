import { getPermalink, getBlogPermalink, getAsset } from './utils/permalinks';

export const headerData = {
  links: [
    {
      text: 'Blog',
      href: getBlogPermalink(),
    },
    {
      text: 'About',
      href: getPermalink('/about'),
    },
    {
      text: 'Categories',
      links: [
        { text: 'OpenShift', href: getPermalink('openshift4', 'category') },
        { text: 'Kubernetes', href: getPermalink('kubernetes', 'category') },
        { text: 'AI', href: getPermalink('ai', 'category') },
        { text: 'Architecture', href: getPermalink('architecture', 'category') },
        { text: 'Networking', href: getPermalink('networking', 'category') },
      ],
    },
  ],
  actions: [{ text: 'GitHub', href: 'https://github.com/midu16', target: '_blank' }],
};

export const footerData = {
  links: [
    {
      title: 'Site',
      links: [
        { text: 'Blog', href: getBlogPermalink() },
        { text: 'About', href: getPermalink('/about') },
      ],
    },
    {
      title: 'Categories',
      links: [
        { text: 'OpenShift', href: getPermalink('openshift4', 'category') },
        { text: 'Kubernetes', href: getPermalink('kubernetes', 'category') },
        { text: 'AI', href: getPermalink('ai', 'category') },
        { text: 'Security', href: getPermalink('security', 'category') },
        { text: 'Networking', href: getPermalink('networking', 'category') },
      ],
    },
    {
      title: 'Elsewhere',
      links: [
        { text: 'GitHub', href: 'https://github.com/midu16' },
        { text: 'LinkedIn', href: 'https://www.linkedin.com/in/mihai-idu-407318123/' },
        { text: 'RSS', href: getAsset('/rss.xml') },
      ],
    },
  ],
  secondaryLinks: [],
  socialLinks: [
    { ariaLabel: 'RSS', icon: 'tabler:rss', href: getAsset('/rss.xml') },
    { ariaLabel: 'GitHub', icon: 'tabler:brand-github', href: 'https://github.com/midu16' },
    {
      ariaLabel: 'LinkedIn',
      icon: 'tabler:brand-linkedin',
      href: 'https://www.linkedin.com/in/mihai-idu-407318123/',
    },
  ],
  footNote: `
    © ${new Date().getFullYear()} Mihai Idu · <a class="text-blue-600 underline dark:text-muted" href="https://github.com/midu16">midu16</a> · Built with <a class="text-blue-600 underline dark:text-muted" href="https://github.com/arthelokyo/astrowind">AstroWind</a>
  `,
};
