import { appRoot } from '@prisma/composer';
import { variable } from '@prisma/composer-prisma-cloud';
import { email } from '@prisma/composer-prisma-cloud/email';
import quotesService from 'quotes/service.ts';
import gatewayService from './service.ts';

export default appRoot('shop', ({ provision }) => {
  const deliveryCredential = provision(variable.secret({ name: 'EMAIL_DELIVERY_CREDENTIAL' }));
  const from = provision(variable({ name: 'EMAIL_FROM' }));
  const mail = provision(email(), { input: { deliveryMode: 'none', from, deliveryCredential } });

  const quotes = provision(quotesService, { deps: { email: mail.send } });
  provision(gatewayService, { deps: { quotes: quotes.rpc } });
});
