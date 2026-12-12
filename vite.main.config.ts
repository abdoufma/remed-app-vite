import { defineConfig } from 'vite';

const flavor = process.env.REMED_FLAVOR === 'client' ? 'client' : 'server';
// Automatic updates use update.electronjs.org, which needs a public GitHub repository per app.
const updateRepo = flavor === 'client' ? process.env.REMED_CLIENT_UPDATE_REPO || '' : process.env.REMED_SERVER_UPDATE_REPO || 'abdoufma/remed-app-vite';

// https://vitejs.dev/config
export default defineConfig({
  define: {
    __REMED_FLAVOR__: JSON.stringify(flavor),
    __REMED_UPDATE_REPO__: JSON.stringify(updateRepo),
    // REMED Serveur of a cabinet: SQLite and the online server baked in at build time
    // (REMED_DEFAULT_DB_TYPE=sqlite REMED_CENTRAL_SERVER_URL=https://app.remed-dz.net).
    // The environment of a launch still wins.
    __REMED_DEFAULT_DB_TYPE__: JSON.stringify(flavor === 'server' ? process.env.REMED_DEFAULT_DB_TYPE || '' : ''),
    __REMED_CENTRAL_SERVER_URL__: JSON.stringify(flavor === 'server' ? process.env.REMED_CENTRAL_SERVER_URL || '' : ''),
  },
  resolve: {
    // Don't try to bundle native modules
    mainFields: ['module', 'jsnext:main', 'jsnext'],
  },
  build: {
    rollupOptions: {
      external: ['node:sqlite'],
    },
  },
});
