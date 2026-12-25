import awsLambdaFastify from '@fastify/aws-lambda';
import { buildApp } from './api/app.js';

type LambdaProxyHandler = ReturnType<typeof awsLambdaFastify>;

let cachedProxy: LambdaProxyHandler | undefined;

function getProxy(): LambdaProxyHandler {
  if (!cachedProxy) {
    const app = buildApp({
      logger: false,
      enableDocs: false,
    });
    cachedProxy = awsLambdaFastify(app);
  }
  return cachedProxy;
}

export const handler: LambdaProxyHandler = (...args) => {
  return getProxy()(...args);
};
