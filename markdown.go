package main

import (
	"bytes"
	"html/template"
	"regexp"
	"strings"

	"github.com/alecthomas/chroma/v2/formatters/html"
	"github.com/yuin/goldmark"
	highlighting "github.com/yuin/goldmark-highlighting/v2"
	"github.com/yuin/goldmark/ast"
	"github.com/yuin/goldmark/extension"
	"github.com/yuin/goldmark/parser"
	"github.com/yuin/goldmark/text"
	"github.com/yuin/goldmark/util"
)

var markdown = goldmark.New(
	goldmark.WithExtensions(extension.GFM, highlighting.NewHighlighting(
		highlighting.WithStyle("github"),
		highlighting.WithFormatOptions(html.WithClasses(true)),
	)),
	goldmark.WithParserOptions(parser.WithASTTransformers(util.Prioritized(referenceTransformer{}, 100)), parser.WithBlockParsers(util.Prioritized(referenceBlock{parser.NewParagraphParser()}, 790))),
)

type referenceTransformer struct{}

var referencePattern = regexp.MustCompile(`>>[0-9]+`)

func (referenceTransformer) Transform(doc *ast.Document, reader text.Reader, _ parser.Context) {
	source := reader.Source()
	var nodes []*ast.Text
	ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if !entering {
			return ast.WalkContinue, nil
		}
		switch n.Kind() {
		case ast.KindLink, ast.KindAutoLink, ast.KindCodeSpan, ast.KindImage, ast.KindRawHTML:
			return ast.WalkSkipChildren, nil
		}
		if t, ok := n.(*ast.Text); ok {
			nodes = append(nodes, t)
		}
		return ast.WalkContinue, nil
	})
	for _, node := range nodes {
		segment := node.Segment
		if segment.Padding != 0 {
			continue
		}
		value := source[segment.Start:segment.Stop]
		matches := referencePattern.FindAllIndex(value, -1)
		if len(matches) == 0 {
			continue
		}
		parent := node.Parent()
		offset := 0
		for _, match := range matches {
			if match[0] > offset {
				parent.InsertBefore(parent, node, ast.NewTextSegment(text.NewSegment(segment.Start+offset, segment.Start+match[0])))
			}
			link := ast.NewLink()
			link.Destination = append([]byte("/posts/"), value[match[0]+2:match[1]]...)
			link.SetAttributeString("adunanza-reference", true)
			link.AppendChild(link, ast.NewTextSegment(text.NewSegment(segment.Start+match[0], segment.Start+match[1])))
			parent.InsertBefore(parent, node, link)
			offset = match[1]
		}
		tail := ast.NewTextSegment(text.NewSegment(segment.Start+offset, segment.Stop))
		tail.SetSoftLineBreak(node.SoftLineBreak())
		tail.SetHardLineBreak(node.HardLineBreak())
		parent.InsertBefore(parent, node, tail)
		parent.RemoveChild(parent, node)
	}
}

func render(s string) template.HTML {
	var b bytes.Buffer
	if err := markdown.Convert([]byte(s), &b); err != nil {
		return template.HTML(template.HTMLEscapeString(s))
	}
	return template.HTML(b.String())
}

// A leading imageboard reference is a paragraph, even though Markdown uses > for quotes.
type referenceBlock struct{ parser.BlockParser }

func (referenceBlock) Trigger() []byte             { return []byte{'>'} }
func (referenceBlock) CanInterruptParagraph() bool { return true }
func (b referenceBlock) Open(parent ast.Node, reader text.Reader, pc parser.Context) (ast.Node, parser.State) {
	line, _ := reader.PeekLine()
	line = bytes.TrimLeft(line, " ")
	if len(line) < 3 || line[0] != '>' || line[1] != '>' || line[2] < '0' || line[2] > '9' {
		return nil, parser.NoChildren
	}
	return b.BlockParser.Open(parent, reader, pc)
}

func referencedPosts(body string) []int64 {
	if !strings.Contains(body, ">>") {
		return nil
	}
	doc := markdown.Parser().Parse(text.NewReader([]byte(body)))
	var ids []int64
	ast.Walk(doc, func(n ast.Node, entering bool) (ast.WalkStatus, error) {
		if link, ok := n.(*ast.Link); entering && ok {
			if _, ok = link.AttributeString("adunanza-reference"); ok {
				if id := number(strings.TrimPrefix(string(link.Destination), "/posts/")); id > 0 {
					ids = append(ids, id)
				}
			}
		}
		return ast.WalkContinue, nil
	})
	return ids
}
