import { defineTemplates } from '@prisma/composer-prisma-cloud/email';
import { type } from 'arktype';

export const templates = defineTemplates({
  daily: {
    data: type({ quote: 'string' }),
    render: ({ quote }) => ({ subject: 'Your quote', html: quote }),
  },
});
