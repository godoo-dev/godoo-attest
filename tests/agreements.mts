import { scenario } from '@godoo-dev/attest';
import { OdooAccessError } from '@godoo-dev/client';

export const rejection = scenario({
  id: 'roles',
  title: 'Private <script>settings</script>',
  source: 'Operations',
}).expectError('Billing cannot edit settings', 'OdooAccessError', () => {
  throw new OdooAccessError('private details', { data: { name: 'odoo.exceptions.AccessError' } });
});
