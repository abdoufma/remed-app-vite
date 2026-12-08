import { app } from 'electron';
import { join } from 'node:path';

// Imported first by the client entry: the client keeps its own data directory
// (and single-instance lock), so it can run beside REMED Serveur on one machine.
app.setName('REMED');
if (!process.env.REMED_USER_DATA_DIR) app.setPath('userData', join(app.getPath('appData'), 'REMED Client'));
