export const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live Dispatch & Tracking API',
    version: '1.0.0',
    description:
      'Real-time food delivery dispatch, high-frequency rider location ingestion, signed payment webhooks, SSE live tracking, and grounded AI support.',
  },
  servers: [{ url: '/', description: 'Current server' }],
  components: {
    securitySchemes: {
      BearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              details: {},
              request_id: { type: 'string' },
            },
            required: ['code', 'message', 'request_id'],
          },
        },
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          payment_status: { type: 'string', enum: ['PENDING', 'PAID', 'FAILED'] },
          total: { type: 'number' },
          subtotal: { type: 'number' },
          delivery_fee: { type: 'number' },
          surge_multiplier: { type: 'number' },
          rider_id: { type: 'string', nullable: true },
          batch_id: { type: 'string', nullable: true },
          eta_seconds: { type: 'integer', nullable: true },
          eta_minutes: { type: 'integer', nullable: true },
        },
        required: ['id', 'status', 'total'],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Health check',
        responses: { '200': { description: 'Service is healthy' } },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register customer, restaurant, or rider',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'name', 'role'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'User created with JWT' } },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Login and obtain JWT',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'JWT issued' } },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create order idempotently (requires Idempotency-Key header)',
        security: [{ BearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer' },
                        price: { type: 'number' },
                      },
                    },
                  },
                  delivery_location: {
                    type: 'object',
                    properties: {
                      lat: { type: 'number' },
                      lng: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created' },
          '400': { description: 'Validation error' },
          '409': { description: 'Idempotency conflict' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Get order details & live ETA',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Order object' } },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Transition order state machine',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Updated order' },
          '409': { description: 'Illegal transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Subscribe to live SSE tracking stream (location, status, ETA)',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'text/event-stream SSE feed' } },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS ping (high frequency)',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  speed_kmh: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location updated' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'List active non-expired dispatch offers for rider',
        security: [{ BearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: { '200': { description: 'Active offers list' } },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a dispatch offer (enforces 30s timeout, single assignment, capacity)',
        security: [{ BearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned' },
          '409': { description: 'Offer expired, already assigned, or rider at capacity' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed payment webhook receiver (HMAC-SHA256)',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 't=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', example: 'payment.succeeded' },
                  data: {
                    type: 'object',
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Webhook processed idempotently' },
          '401': { description: 'Invalid or replayed signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI support assistant with real tool calls & delay classification',
        security: [{ BearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Grounded answer and ops delay classification' } },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Create bulk test actors (enabled when ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['near'],
                properties: {
                  riders: { type: 'integer' },
                  restaurants: { type: 'integer' },
                  customers: { type: 'integer' },
                  rider_capacity: { type: 'integer' },
                  near: {
                    type: 'object',
                    properties: { lat: { type: 'number' }, lng: { type: 'number' } },
                  },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'Created actors with JWT tokens' } },
      },
    },
  },
};
