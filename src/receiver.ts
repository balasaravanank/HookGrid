import Fastify from 'fastify';

const app = Fastify();

app.post('/hook', async (req) => {
  console.log('received webhook:', JSON.stringify(req.body));
  return { ok: true };
});

app.listen({ port: 9000, host: '0.0.0.0' });

