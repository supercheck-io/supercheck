'use client';
import type { ComponentProps } from 'react';
import { createOpenAPIPage } from 'fumadocs-openapi/ui';

const PlaygroundPage = createOpenAPIPage({
  playground: {
    fetchOptions: { requestTimeout: 30 },
  },
});

const ReferencePage = createOpenAPIPage({ playground: { enabled: false } });

/** The playground sends responses through the docs proxy, so an operation that returns a stored secret has none. */
const NO_PLAYGROUND = new Set(['/api/projects/{id}/variables/{variableId}/decrypt']);

export default function OpenAPIPage(props: ComponentProps<typeof PlaygroundPage>) {
  const hidden = 'operations' in props && props.operations?.some(({ path }) => NO_PLAYGROUND.has(path));
  return hidden ? <ReferencePage {...props} /> : <PlaygroundPage {...props} />;
}
