import * as z from 'zod';

// Extension pages forbid building code from strings; keep zod from trying.
z.config({ jitless: true });
