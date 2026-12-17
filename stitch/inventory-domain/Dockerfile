FROM ghcr.io/hgarrereyn/stitch-javascript@sha256:f1fdf42ae95adb4716cddb67ead3842b8654a7c0a7e790795617935d64a30449
COPY --from=source package.json tsconfig.json /src/
COPY --from=source src/shared/primitives /src/src/shared/primitives
COPY --from=source src/modules/catalog/domain /src/src/modules/catalog/domain
COPY --from=source src/modules/inventory/domain /src/src/modules/inventory/domain
COPY --from=source src/modules/sales/domain /src/src/modules/sales/domain
COPY --from=source node_modules/typescript /src/node_modules/typescript
WORKDIR /src
RUN printf 'export type { ProductId, BundleId } from "./domain/identifiers";\n' > /src/src/modules/catalog/index.d.ts
RUN node /src/node_modules/typescript/bin/tsc \
  --module commonjs \
  --moduleResolution node \
  --target es2022 \
  --esModuleInterop \
  --strict \
  --skipLibCheck \
  --outDir /opt/node_modules/inventory-commerce-core \
  src/shared/primitives/identifiers.ts \
  src/shared/primitives/result.ts \
  src/shared/primitives/money.ts \
  src/modules/catalog/domain/identifiers.ts \
  src/modules/catalog/domain/bundle-availability.ts \
  src/modules/inventory/domain/identifiers.ts \
  src/modules/inventory/domain/inventory-position.ts \
  src/modules/sales/domain/identifiers.ts \
  src/modules/sales/domain/entities.ts \
  src/modules/sales/domain/returns.ts
RUN printf '{"name":"inventory-commerce-core","version":"0.1.0","main":"modules/inventory/domain/inventory-position.js"}\n' > /opt/node_modules/inventory-commerce-core/package.json
