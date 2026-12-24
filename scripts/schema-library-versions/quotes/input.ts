import { field, secretString } from '@prisma/composer/arktype';
import { type } from 'arktype';

export const quotesInput = type({
  source: field(type('string')),
  retries: field(type('string.integer.parse')).default('3'),
  apiKey: secretString(),
});

export const accepted: (typeof quotesInput.inferIn)['source'] = 'classics';

// @ts-expect-error a number does not fit a wrapped text field
export const refused: (typeof quotesInput.inferIn)['source'] = 3;
