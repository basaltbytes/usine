import { type AnyRouter, Link, useRouter } from "@tanstack/react-router";
import { Schema } from "effect";
import { type ComponentProps, createContext, use } from "react";
import { Streamdown, type Components, type StreamdownProps } from "streamdown";
import remarkGfm from "remark-gfm";
import { Reference } from "~/components/references/reference";
import { ReferenceScopeContext } from "~/components/references/scope";
import { REFERENCE_ELEMENT, remarkReferences } from "~/lib/references/syntax";
import { clientConfig } from "~/lib/client";
import { cn } from "~/lib/utils";

type RemarkPlugins = NonNullable<StreamdownProps["remarkPlugins"]>;

const REMARK_PLUGINS: RemarkPlugins = [remarkGfm];

const LINK_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/** Returns `url` if it is absolute with an `http`, `https`, or `mailto` scheme. */
const linkTarget = (url: string | undefined) =>
  url !== undefined && URL.canParse(url) && LINK_SCHEMES.has(new URL(url).protocol)
    ? url
    : undefined;

/**
 * Returns the path, query, and fragment of `url` if it opens a page of the app: a path from the
 * root, or a URL on the page's origin, that one of `router`'s routes matches whole.
 */
const appHref = (url: string | undefined, router: AnyRouter | null): string | undefined => {
  if (url === undefined || router === null) return undefined;
  const { webOrigins } = clientConfig();
  const absolute = URL.canParse(url);
  if (!absolute && !(url.startsWith("/") && !url.startsWith("//"))) return undefined;
  const target = new URL(url, webOrigins[0]);
  if (
    !webOrigins.includes(target.origin) ||
    (absolute && !["http:", "https:"].includes(target.protocol))
  )
    return undefined;
  const [, params, route] = router.getMatchedRoutes(target.pathname);
  return route === undefined || params["**"] !== undefined
    ? undefined
    : `${target.pathname}${target.search}${target.hash}`;
};

const InsideLink = createContext(false);

type MarkdownLinkProps = ComponentProps<"a"> & { node?: unknown };

// A page of the app opens in place and another site in a new tab, whatever target the props carry.
const MarkdownLink = ({
  node: _node,
  href,
  target: _target,
  children,
  ...props
}: MarkdownLinkProps) => {
  // Markdown outside a router, as in a component test, links no page of the app.
  const router: AnyRouter | null = useRouter({ warn: false });
  const page = appHref(href, router);
  const target = linkTarget(href);
  return page !== undefined ? (
    <InsideLink value={true}>
      {/* Typed with a string path, so `href` names the page that `appHref` matched, with no `to`. */}
      <Link<AnyRouter, string, string> {...props} href={page}>
        {children}
      </Link>
    </InsideLink>
  ) : target === undefined ? (
    <span>{children}</span>
  ) : (
    <InsideLink value={true}>
      <a {...props} href={target} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    </InsideLink>
  );
};

type MarkdownImageProps = ComponentProps<"img"> & { node?: unknown };

// Markdown here comes from agents, tools, and issues, and an image would load its URL without a click.
const MarkdownImage = ({ src, alt }: MarkdownImageProps) => {
  const insideLink = use(InsideLink);
  const target = Schema.is(Schema.String)(src) ? linkTarget(src) : undefined;
  const label = alt !== undefined && alt !== "" ? alt : (target ?? "");
  return target === undefined || insideLink ? (
    <span>{label}</span>
  ) : (
    <a href={target} target="_blank" rel="noopener noreferrer">
      {label}
    </a>
  );
};

type MarkdownTableProps = ComponentProps<"table"> & { node?: unknown };

// A table wraps its cells to fit the column; under 448px it keeps each cell on one line and scrolls.
const MarkdownTable = ({ node: _node, className, ...props }: MarkdownTableProps) => (
  <div className="@container overflow-x-auto">
    <table {...props} className={cn("@max-md:w-max @max-md:max-w-none", className)} />
  </div>
);

// Keep shadcn/typeset in charge of prose, lists, tables, and code in both rendering modes.
const COMPONENTS: Components = {
  p: "p",
  strong: "strong",
  h1: "h1",
  h2: "h2",
  h3: "h3",
  h4: "h4",
  h5: "h5",
  h6: "h6",
  blockquote: "blockquote",
  ol: "ol",
  ul: "ul",
  li: "li",
  hr: "hr",
  code: "code",
  pre: "pre",
  thead: "thead",
  tbody: "tbody",
  tr: "tr",
  th: "th",
  td: "td",
  a: MarkdownLink,
  img: MarkdownImage,
  table: MarkdownTable,
  [REFERENCE_ELEMENT]: Reference,
};

export type MarkdownMode = NonNullable<StreamdownProps["mode"]>;

type MarkdownProps = {
  readonly children: string;
  readonly className?: string;
  readonly mode?: MarkdownMode;
  readonly remarkPlugins?: RemarkPlugins;
  readonly components?: Components;
};

/**
 * Renders Markdown with the styles in src/typeset.css; `remarkPlugins` and `components` are merged with the defaults.
 * A path that a route of the app matches links to that page; other links open in a new tab and only for `http`,
 * `https`, and `mailto` URLs. Images render as links, and raw HTML renders as text. Inside a `ReferenceScopeContext`,
 * the tasks, runs, source lines, and names that the text writes link to what they name.
 */
export const Markdown = ({
  children,
  className,
  mode = "static",
  remarkPlugins = [],
  components = {},
}: MarkdownProps) => {
  const scoped = use(ReferenceScopeContext) !== undefined;
  return (
    <Streamdown
      className={cn("typeset typeset-chat space-y-(--typeset-flow)", className)}
      mode={mode}
      // Leave raw HTML as text. Only remark plugins can create custom elements like references.
      rehypePlugins={[]}
      remarkPlugins={[...REMARK_PLUGINS, ...(scoped ? [remarkReferences] : []), ...remarkPlugins]}
      components={{ ...components, ...COMPONENTS }}
    >
      {children}
    </Streamdown>
  );
};
