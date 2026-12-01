import type { ModuleId } from '@hz/shared';

/**
 * English names, hints and pages of the optional modules. The German ones stay in
 * lib/modules.ts (MODULE_LABEL, MODULE_HINT, MODULE_PAGE), which untranslated pages
 * still import; moduleLabel()/moduleHint()/modulePage() pick by language.
 */
export const MODULE_LABEL_EN: Record<ModuleId, string> = {
  github: 'GitHub',
  homeassistant: 'Home Assistant',
  games: 'Game servers',
  proxmox: 'Proxmox',
  dnsfilter: 'DNS filter (Pi-hole/AdGuard)',
  fritzbox: 'FRITZ!Box',
  uptimekuma: 'Uptime Kuma',
  storage: 'NAS and storage',
  logsearch: 'Log search',
  vulnscan: 'Vulnerability scan',
  fail2ban: 'Fail2ban',
  discordbot: 'Discord bot',
  voice: 'Voice control',
  tasks: 'Scheduled tasks',
  selfheal: 'Self-healing',
  speedtest: 'Speed test',
  domains: 'Domains and certificates',
  apps: 'App store',
  cloud: 'Cloud servers',
  printer: '3D printer',
  ai: 'AI suggestions',
  finance: 'Finance',
  cloudhetzner: 'Cloud: Hetzner',
  clouddigitalocean: 'Cloud: DigitalOcean',
  cloudvultr: 'Cloud: Vultr',
  cloudoracle: 'Cloud: Oracle (OCI)',
  door: 'Door and intercom',
  projects: 'Project hosting',
  filerequest: 'File request links',
  switchbot: 'SwitchBot',
};

export const MODULE_HINT_EN: Record<ModuleId, string> = {
  github: 'Repos, CI, deploy at the push of a button. Needs a GitHub token.',
  homeassistant: 'Your home through Home Assistant: switches, temperature, power.',
  games: 'Game servers from templates and user links for friends.',
  proxmox: 'VMs and LXC containers on Proxmox: status, start, shut down.',
  dnsfilter: 'Pi-hole or AdGuard Home: queries, blocked, pause blocking.',
  fritzbox: 'Internet status and devices on the network over TR-064, restart the box.',
  uptimekuma: 'Show monitors from Uptime Kuma and take them over as own checks.',
  storage: 'RAID, volumes and disks (SMART, temperature) in the server detail, e.g. for a NAS.',
  logsearch: 'Search the logs of all containers on all servers',
  vulnscan: 'Check the images of running containers with Trivy at night',
  fail2ban: 'See and unban banned IPs per server',
  discordbot: 'Friends start game servers with /start, with the rights of their user link',
  voice: 'Echo Show and Alexa through Home Assistant',
  tasks:
    'Restart containers, update stacks, clean up Docker on a schedule. Commands only on servers with agent --tasks.',
  selfheal:
    'Restarts hanging containers (unhealthy, crash, website DOWN), at most 3 times in 30 min.',
  speedtest:
    'Measures download, upload and ping against speed.cloudflare.com. Every run uses data volume.',
  domains: 'DNS records at Cloudflare or DuckDNS and Let’s Encrypt certificates.',
  apps: 'Install Jellyfin, Nextcloud, Vaultwarden and more from templates on a server.',
  cloud: 'Order servers at Azure that only run while people play. Costs money.',
  printer:
    'Bambu Lab printers on the LAN: status, camera, pause, files and printing via the agent.',
  ai: 'A language model sorts and explains the suggestions and answers questions. Optional: needs an API key or a local model, sends a redacted snapshot.',
  finance:
    'Income, expenses and savings goals from Firefly III (bank sync) and Ghostfolio (portfolio). Read only.',
  cloudhetzner: 'Order servers at Hetzner Cloud (needs Cloud servers). It costs even when off.',
  clouddigitalocean:
    'Order droplets at DigitalOcean (needs Cloud servers). They cost even when off.',
  cloudvultr: 'Order servers at Vultr (needs Cloud servers). It costs even when off.',
  cloudoracle:
    'Order VMs at Oracle Cloud (needs Cloud servers), Always Free too. Asleep only storage costs.',
  door: 'Doorbell with picture to the phone and the wall, open with a code. Needs Home Assistant.',
  projects:
    'Build and run your own repos from a link on a server, with rollback. Tailnet only by default.',
  filerequest:
    'A public link others use to send you files (e.g. 3MF/STL). Upload only, with virus scan and quarantine. Needs the share gateway.',
  switchbot:
    'Smart Lock, Bot, curtain, plugs and sensors through the SwitchBot cloud or Home Assistant. Unlocking only with a code, a push on every unlock.',
};

export const MODULE_PAGE_EN: Record<ModuleId, string> = {
  github: 'GitHub',
  homeassistant: 'Home',
  games: 'Game servers',
  proxmox: 'VMs',
  dnsfilter: 'Network',
  fritzbox: 'Network',
  uptimekuma: 'Websites',
  storage: 'Servers',
  logsearch: 'Log search',
  vulnscan: 'Security',
  fail2ban: 'Security',
  discordbot: 'Settings',
  voice: 'Settings',
  tasks: 'Automation',
  selfheal: 'Automation',
  speedtest: 'Internet',
  domains: 'Internet',
  apps: 'Apps',
  cloud: 'Cloud',
  printer: '3D printer',
  ai: 'Suggestions',
  finance: 'Finance',
  cloudhetzner: 'Cloud',
  clouddigitalocean: 'Cloud',
  cloudvultr: 'Cloud',
  cloudoracle: 'Cloud',
  door: 'Door',
  projects: 'Projects',
  filerequest: 'File requests',
  switchbot: 'SwitchBot',
};
