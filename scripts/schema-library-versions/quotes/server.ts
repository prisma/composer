import { serve } from '@prisma/composer/service-rpc';
import service from './service.ts';

export default serve(service, {
  rpc: { random: async () => ({ quote: 'Make it work, make it right, make it fast.' }) },
});
