declare const Deno: {
  serve(handler: (request: Request) => Response | Promise<Response>): void;
};

Deno.serve((_request) =>
  new Response(JSON.stringify({ status: "ok", service: "health-check", sprint: 0 }), {
    headers: { "Content-Type": "application/json" },
  }),
);
