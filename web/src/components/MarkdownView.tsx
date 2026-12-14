import { Fragment, type ReactNode } from 'react';

const inlinePattern =
  /`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|\[([^\]]+)\]\(([^\s)]+)\)/g;

export function markdownPreview(text: string): string {
  return text.trim().split('\n', 1)[0]!
    .replace(/^(?:#{1,6}|>|[-*])\s+/, '')
    .replace(inlinePattern, (token, label) => {
      if (label) return label;
      const marker = token.startsWith('**') || token.startsWith('__') ? 2 : 1;
      return token.slice(marker, -marker);
    });
}

function renderInline(text: string): ReactNode[] {
  // Tokenize inline code, emphasis, and links safely without dangerouslySetInnerHTML.
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let key = 0;

  for (const match of text.matchAll(inlinePattern)) {
    if (match.index > lastIndex) {
      nodes.push(<Fragment key={key++}>{text.slice(lastIndex, match.index)}</Fragment>);
    }
    const [token, label, target] = match;
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={key++} className="tf-md-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      nodes.push(<strong key={key++}>{renderInline(token.slice(2, -2))}</strong>);
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(<em key={key++}>{renderInline(token.slice(1, -1))}</em>);
    } else if (target && /^https?:\/\//i.test(target)) {
      nodes.push(
        <a
          key={key++}
          href={target}
          target="_blank"
          rel="noopener noreferrer"
          className="tf-md-link"
        >
          {label}
        </a>,
      );
    } else if (label && target && !/^(?:[a-z][a-z0-9+.-]*:|[/?#])/i.test(target)) {
      nodes.push(
        <code key={key++} className="tf-md-code" title={target}>
          {label.replace(/^`([^`]+)`$/, '$1')}
        </code>,
      );
    } else {
      nodes.push(<Fragment key={key++}>{token}</Fragment>);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(<Fragment key={key++}>{text.slice(lastIndex)}</Fragment>);
  }
  return nodes;
}

export function MarkdownView({ text, className }: { text: string; className?: string }) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^```(\S*)\s*$/);
    if (fenceMatch) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={key++} className="tf-md-pre tf-mono">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // Heading (# .. ####)
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      blocks.push(
        <div key={key++} className={`tf-md-h tf-md-h${level}`}>
          {renderInline(headingMatch[2]!.trim())}
        </div>,
      );
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(line.trim())) {
      blocks.push(<hr key={key++} className="tf-md-hr" />);
      i++;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote key={key++} className="tf-md-quote">
          {quoteLines.map((q, idx) => (
            <div key={idx}>{renderInline(q)}</div>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\s*[-*•]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={key++} className="tf-md-list">
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list (1. / 2. / ① ②)
    if (/^\s*(\d+[.)]|[①②③④⑤⑥⑦⑧⑨⑩])\s*/.test(line)) {
      const items: { marker: string; body: string }[] = [];
      while (i < lines.length && /^\s*(\d+[.)]|[①②③④⑤⑥⑦⑧⑨⑩])\s*/.test(lines[i]!)) {
        const m = lines[i]!.match(/^\s*(\d+[.)]|[①②③④⑤⑥⑦⑧⑨⑩])\s*(.*)$/)!;
        items.push({ marker: m[1]!, body: m[2]! });
        i++;
      }
      blocks.push(
        <div key={key++} className="tf-md-olist">
          {items.map((item, idx) => (
            <div key={idx} className="tf-md-oitem">
              <span className="tf-md-omarker tf-mono">{item.marker}</span>
              <span>{renderInline(item.body)}</span>
            </div>
          ))}
        </div>,
      );
      continue;
    }

    // Paragraph (consume contiguous plain lines until blank or block starter)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !/^```/.test(lines[i]!) &&
      !/^#{1,4}\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^\s*[-*•]\s+/.test(lines[i]!) &&
      !/^\s*(\d+[.)]|[①②③④⑤⑥⑦⑧⑨⑩])\s*/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    blocks.push(
      <p key={key++} className="tf-md-p">
        {paraLines.map((pl, idx) => (
          <Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInline(pl)}
          </Fragment>
        ))}
      </p>,
    );
  }

  return <div className={className ? `tf-md ${className}` : 'tf-md'}>{blocks}</div>;
}
