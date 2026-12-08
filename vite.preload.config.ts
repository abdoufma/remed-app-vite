import { defineConfig } from 'vite';

// https://vitejs.dev/config
export default defineConfig({
  define: { __REMED_FLAVOR__: JSON.stringify(process.env.REMED_FLAVOR === 'client' ? 'client' : 'server') },
});
