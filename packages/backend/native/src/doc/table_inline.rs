use std::{collections::HashMap, ops::Range};

use affine_doc_loader::ParseError;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use url::Url;
use uuid::Uuid;
use y_octo::{Any, Doc, TextAttributes, TextDeltaOp, TextInsert, Value};

use super::footnotes::is_table_cell;

type Cells = HashMap<String, Vec<TextDeltaOp>>;

#[derive(Default)]
struct Cell {
  runs: Vec<TextDeltaOp>,
  attributes: TextAttributes,
  nesting: Vec<TextAttributes>,
  styled: bool,
  unsupported: bool,
}

impl Cell {
  fn content(&mut self, event: Event<'_>) {
    match event {
      Event::Text(text) => self.push(text.to_string(), self.attributes.clone()),
      Event::Code(text) => {
        self.styled = true;
        let mut attributes = self.attributes.clone();
        attributes.insert("code".into(), Any::from(true));
        self.push(text.to_string(), attributes);
      }
      Event::SoftBreak | Event::HardBreak => self.push("\n".into(), self.attributes.clone()),
      Event::Start(tag) => {
        let (name, value) = match tag {
          Tag::Strong => ("bold", Any::from(true)),
          Tag::Emphasis => ("italic", Any::from(true)),
          Tag::Strikethrough => ("strike", Any::from(true)),
          Tag::Link { dest_url, .. } if safe_link(&dest_url) => ("link", Any::String(dest_url.to_string())),
          _ => {
            self.unsupported = true;
            return;
          }
        };
        self.styled = true;
        self.nesting.push(self.attributes.clone());
        self.attributes.insert(name.into(), value);
      }
      Event::End(_) => {
        if let Some(attributes) = self.nesting.pop() {
          self.attributes = attributes;
        }
      }
      _ => self.unsupported = true,
    }
  }

  fn push(&mut self, text: String, attributes: TextAttributes) {
    if !text.is_empty() {
      self.runs.push(TextDeltaOp::Insert {
        insert: TextInsert::Text(text),
        format: (!attributes.is_empty()).then_some(attributes),
      });
    }
  }
}

fn safe_link(value: &str) -> bool {
  if value.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\') {
    return false;
  }
  value.starts_with("/workspace/")
    || Url::parse(value).is_ok_and(|url| {
      matches!(url.scheme(), "https" | "http" | "mailto") && url.username().is_empty() && url.password().is_none()
    })
}

pub(super) fn prepare(markdown: &str) -> (String, Cells) {
  let token = format!("AFFINETABLE{}X", Uuid::new_v4().simple());
  let mut markers = Cells::new();
  let mut replacements: Vec<(Range<usize>, String)> = Vec::new();
  let mut current = None;
  let mut in_footnote = false;
  let options = Options::ENABLE_TABLES
    | Options::ENABLE_STRIKETHROUGH
    | Options::ENABLE_FOOTNOTES
    | Options::ENABLE_MATH
    | Options::ENABLE_TASKLISTS
    | Options::ENABLE_HEADING_ATTRIBUTES;
  for (event, range) in Parser::new_ext(markdown, options).into_offset_iter() {
    match event {
      Event::Start(Tag::FootnoteDefinition(_)) => in_footnote = true,
      Event::End(TagEnd::FootnoteDefinition) => in_footnote = false,
      Event::Start(Tag::TableCell) if !in_footnote => current = Some((range, Cell::default())),
      Event::End(TagEnd::TableCell) => {
        if let Some((range, cell)) = current.take()
          && cell.styled
          && !cell.unsupported
          && !cell.runs.is_empty()
        {
          let marker = format!("{token}{}X", markers.len());
          markers.insert(marker.clone(), cell.runs);
          replacements.push((range, marker));
        }
      }
      other => {
        if let Some((_, cell)) = current.as_mut() {
          cell.content(other);
        }
      }
    }
  }
  let mut marked = markdown.to_string();
  for (range, marker) in replacements.into_iter().rev() {
    marked.replace_range(range, &marker);
  }
  (marked, markers)
}

pub(super) fn write(binary: Vec<u8>, mut cells: Cells) -> Result<Option<Vec<u8>>, ParseError> {
  if cells.is_empty() {
    return Ok(Some(binary));
  }
  let doc = Doc::try_from_binary_v1(binary)?;
  for mut block in doc.get_map("blocks")?.values().filter_map(|value| value.to_map()) {
    let matches = block
      .entries()
      .filter_map(|(key, value)| {
        let Value::Any(Any::String(marker)) = value else {
          return None;
        };
        if is_table_cell(key) {
          cells.remove(&marker).map(|runs| (key.to_string(), runs))
        } else {
          None
        }
      })
      .collect::<Vec<_>>();
    for (key, runs) in matches {
      let mut text = doc.create_text()?;
      block.insert(key, text.clone())?;
      text.apply_delta(&runs)?;
    }
  }
  if !cells.is_empty() {
    return Ok(None);
  }
  Ok(Some(doc.encode_update_v1()?))
}

pub(super) fn validate_update(binary: &[u8], delta: &[u8]) -> Result<(), ParseError> {
  if !binary
    .windows(b"prop:cells.".len())
    .any(|window| window == b"prop:cells.")
  {
    return Ok(());
  }
  let mut doc = Doc::try_from_binary_v1(binary)?;
  let mut cells = Vec::new();
  for (id, value) in doc.get_map("blocks")?.entries() {
    if let Some(block) = value.to_map() {
      for (key, value) in block.entries() {
        if !is_table_cell(key) {
          continue;
        }
        let Some(text) = value.to_text() else { continue };
        let original = text.to_delta();
        if original.iter().any(|op| match op {
          TextDeltaOp::Insert {
            insert: TextInsert::Embed(_),
            ..
          } => true,
          TextDeltaOp::Insert {
            format: Some(format), ..
          } => format.keys().any(|name| name != "footnote"),
          _ => false,
        }) {
          cells.push((id.to_string(), key.to_string(), original));
        }
      }
    }
  }
  if cells.is_empty() {
    return Ok(());
  }
  doc.apply_update_from_binary_v1(delta)?;
  let blocks = doc.get_map("blocks")?;
  for (id, key, original) in cells {
    let after = blocks
      .get(&id)
      .and_then(|value| value.to_map())
      .and_then(|block| block.get(&key))
      .and_then(|value| value.to_text());
    if !after.is_some_and(|text| text.to_delta() == original) {
      return Err(ParseError::ParserError(
        "This Markdown edit would change a formatted table. Use update_document_blocks for the table.".into(),
      ));
    }
  }
  Ok(())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn creates_native_formatted_cells_and_leaves_unformatted_cells() {
    let markdown = "| Title | Format |\n| --- | --- |\n| [link](https://example.com) | **bold** and `code` |";
    let (prepared, markers) = prepare(markdown);
    assert_eq!(markers.len(), 2);
    let binary = affine_doc_loader::build_full_doc("Table", &prepared, "sample").unwrap();
    let doc = Doc::try_from_binary_v1(write(binary, markers).unwrap().unwrap()).unwrap();
    let cells = doc
      .get_map("blocks")
      .unwrap()
      .values()
      .filter_map(|value| value.to_map())
      .flat_map(|block| block.values().filter_map(|value| value.to_text()).collect::<Vec<_>>())
      .flat_map(|text| text.to_delta())
      .filter_map(|operation| match operation {
        TextDeltaOp::Insert {
          insert: TextInsert::Text(text),
          format: Some(format),
        } => Some((text, format)),
        _ => None,
      })
      .collect::<HashMap<_, _>>();
    assert_eq!(cells["link"]["link"], Any::String("https://example.com".into()));
    assert_eq!(cells["bold"]["bold"], Any::from(true));
    assert_eq!(cells["code"]["code"], Any::from(true));
  }

  #[test]
  fn protects_native_cells_during_markdown_updates() {
    let markdown = "Start.\n\n| Title | Format |\n| --- | --- |\n| [link](https://example.com) | old |";
    let binary = crate::doc::create_markdown_document("Table", markdown, "sample").unwrap();
    let exported = affine_doc_loader::parse_doc_to_markdown(binary.clone(), "sample".into(), true, None)
      .unwrap()
      .markdown;
    assert!(crate::doc::update_markdown_document(&binary, &exported.replace("Start.", "New."), "sample").is_ok());
    let error = crate::doc::update_markdown_document(&binary, &exported.replace("old", "new"), "sample")
      .unwrap_err()
      .to_string();
    assert!(error.contains("update_document_blocks"));
  }

  #[test]
  fn respects_math_and_original_document_size() {
    let math = "| Math |\n| --- |\n| $**literal**$ |";
    let (prepared, cells) = prepare(math);
    assert_eq!(prepared, math);
    assert!(cells.is_empty());
    let oversized = format!("| Title |\n| --- |\n| **{}** |", "x".repeat(1_000_000));
    let error = crate::doc::create_markdown_document("Table", &oversized, "sample")
      .unwrap_err()
      .to_string();
    assert!(error.contains("markdown_too_large"));
    let near_limit = format!(
      "{}\n\n| Title |\n| --- |\n{}",
      "x".repeat(998_000),
      "| **x** |\n".repeat(150)
    );
    assert!(crate::doc::create_markdown_document("Table", &near_limit, "sample").is_ok());
  }

  #[test]
  fn preserves_tables_inside_footnote_definitions_and_asides() {
    let footnote =
      "Body[^n]\n\n[^n]: Details.\n\n    | A | B |\n    | --- | --- |\n    | **foo** | [bar](https://example.com) |";
    let aside = "<aside>\n\n| A | B |\n| --- | --- |\n| **foo** | [bar](https://example.com) |\n\n</aside>";
    for markdown in [footnote, aside] {
      let binary = crate::doc::create_markdown_document("Table", markdown, "sample").unwrap();
      let exported = crate::doc::footnotes::read(binary, "sample".into(), false, None)
        .unwrap()
        .markdown;
      assert!(exported.contains("foo"));
      assert!(!exported.contains("AFFINETABLE"));
    }
  }
}
