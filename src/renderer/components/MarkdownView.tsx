import React, { useMemo, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import plaintext from 'highlight.js/lib/languages/plaintext';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { Check, Code2, Copy } from 'lucide-react';

hljs.registerLanguage('bash', bash);
hljs.registerLanguage('sh', bash);
hljs.registerLanguage('zsh', bash);
hljs.registerLanguage('shell', bash);
hljs.registerLanguage('css', css);
hljs.registerLanguage('diff', diff);
hljs.registerLanguage('go', go);
hljs.registerLanguage('java', java);
hljs.registerLanguage('javascript', javascript);
hljs.registerLanguage('js', javascript);
hljs.registerLanguage('jsx', javascript);
hljs.registerLanguage('json', json);
hljs.registerLanguage('markdown', markdown);
hljs.registerLanguage('md', markdown);
hljs.registerLanguage('plaintext', plaintext);
hljs.registerLanguage('text', plaintext);
hljs.registerLanguage('txt', plaintext);
hljs.registerLanguage('python', python);
hljs.registerLanguage('py', python);
hljs.registerLanguage('rust', rust);
hljs.registerLanguage('rs', rust);
hljs.registerLanguage('sql', sql);
hljs.registerLanguage('typescript', typescript);
hljs.registerLanguage('ts', typescript);
hljs.registerLanguage('tsx', typescript);
hljs.registerLanguage('xml', xml);
hljs.registerLanguage('html', xml);
hljs.registerLanguage('yaml', yaml);
hljs.registerLanguage('yml', yaml);

const REMARK_PLUGINS = [remarkGfm];

const LANG_LABELS: Record<string, string> = {
  text: '纯文本',
  txt: '纯文本',
  plaintext: '纯文本',
  sh: 'bash',
  zsh: 'bash',
  shell: 'bash',
  js: 'javascript',
  ts: 'typescript',
  py: 'python',
  yml: 'yaml',
};

interface CodeBlockProps {
  language: string;
  code: string;
}

const CodeBlock = React.memo(function CodeBlock({ language, code }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);

  const highlighted = useMemo(() => {
    const lang = language.toLowerCase();
    try {
      if (lang && hljs.getLanguage(lang)) {
        return hljs.highlight(code, { language: lang, ignoreIllegals: true }).value;
      }
      if (code.length < 4000) {
        return hljs.highlightAuto(code, ['json', 'java', 'typescript', 'bash', 'sql', 'python', 'yaml']).value;
      }
    } catch {
      // Fallback to escaped plaintext
    }
    return null;
  }, [language, code]);

  const label = language ? LANG_LABELS[language.toLowerCase()] || language : '纯文本';

  const onCopy = async () => {
    await (window.sessionHub ? window.sessionHub.copyText(code) : navigator.clipboard.writeText(code));
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="codex-codeblock">
      <div className="codex-codeblock-header">
        <span className="codex-codeblock-lang">
          <Code2 size={13} strokeWidth={1.8} />
          <span>{label}</span>
        </span>
        <button className="codex-codeblock-copy" onClick={() => void onCopy()} title="复制代码">
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="codex-codeblock-pre">
        {highlighted ? (
          <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />
        ) : (
          <code>{code}</code>
        )}
      </pre>
    </div>
  );
});

interface MarkdownViewProps {
  content: string;
  onLinkClick: (href?: string) => void;
}

export const MarkdownView = React.memo(function MarkdownView({ content, onLinkClick }: MarkdownViewProps) {
  const components = useMemo(
    () => ({
      a: ({ href, children, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
        <a
          {...rest}
          href={href}
          className="md-link"
          onClick={(e) => {
            e.preventDefault();
            onLinkClick(href);
          }}
        >
          {children}
        </a>
      ),
      table: ({ children, ...rest }: React.TableHTMLAttributes<HTMLTableElement>) => (
        <div className="md-table-wrap">
          <table {...rest}>{children}</table>
        </div>
      ),
      pre: ({ children }: React.HTMLAttributes<HTMLPreElement>) => <>{children}</>,
      code: ({ className, children, ...rest }: React.HTMLAttributes<HTMLElement>) => {
        const match = /language-([\w-]+)/.exec(className || '');
        const text = String(children ?? '').replace(/\n$/, '');
        const isBlock = Boolean(match) || text.includes('\n');
        if (isBlock) {
          return <CodeBlock language={match?.[1] || ''} code={text} />;
        }
        return (
          <code className="md-inline-code" {...rest}>
            {children}
          </code>
        );
      },
    }),
    [onLinkClick]
  );

  return (
    <div className="md-body">
      <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components}>
        {content}
      </ReactMarkdown>
    </div>
  );
});
