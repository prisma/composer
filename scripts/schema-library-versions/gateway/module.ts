import { appRoot } from '@prisma/composer';
import { variable } from '@prisma/composer-prisma-cloud';
import { email } from '@prisma/composer-prisma-cloud/email';
import quotesService from 'quotes/service.ts';
import gatewayService from './service.ts';

export default appRoot('shop', ({ provision }) => {
  const deliveryCredential = provision(variable.secret({ name: 'EMAIL_DELIVERY_CREDENTIAL' }));
  const from = provision(variable({ name: 'EMAIL_FROM' }));
  const mail = provision(email(), { input: { deliveryMode: 'none', from, deliveryCredential } });

  const source = provision(variable({ name: 'QUOTES_SOURCE' }));
  const apiKey = provision(variable.secret({ name: 'QUOTES_API_KEY' }));
  const quotes = provision(quotesService, {
    deps: { email: mail.send },
    input: { source, apiKey },
  });
  provision(gatewayService, { deps: { quotes: quotes.rpc } });
});
