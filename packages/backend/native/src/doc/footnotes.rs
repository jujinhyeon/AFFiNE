use std::{
  collections::{BTreeMap, HashMap, HashSet, hash_map::Entry},
  ops::Range,
  rc::Rc,
};

use affine_doc_loader::{self, MarkdownResult, ParseError};
use pulldown_cmark::{CowStr, Event, LinkType, Options, Parser, Tag};
use serde::{Deserialize, Serialize};
use url::{Url, form_urlencoded};
use uuid::Uuid;
use y_octo::{
  Any, CrdtWrite, Doc, RawEncoder, StateVector, Text, TextAttributes, TextDeltaOp, TextInsert, Update, Value,
};

const TEXT_NOTE_URL: &str = "data:text/plain;charset=utf-8,";
pub(super) const MAX_MARKDOWN_BYTES: usize = 1_000_000;

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
struct Footnote {
  label: String,
  reference: BTreeMap<String, String>,
}

fn events(markdown: &str) -> impl Iterator<Item = (Event<'_>, Range<usize>)> {
  Parser::new_ext(
    markdown,
    Options::ENABLE_FOOTNOTES | Options::ENABLE_TABLES | Options::ENABLE_MATH,
  )
  .into_offset_iter()
}

fn normalize(label: &str) -> String {
  label.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

fn encode_uri(value: &str) -> String {
  form_urlencoded::byte_serialize(value.as_bytes())
    .collect::<String>()
    .replace('+', "%20")
}

fn decode_uri(value: &str) -> String {
  let query = format!("value={value}");
  form_urlencoded::parse(query.as_bytes())
    .next()
    .map_or_else(String::new, |(_, value)| value.into_owned())
}

fn can_open(url: &str) -> bool {
  Url::parse(url).is_ok_and(|url| match url.scheme() {
    "http" | "https" | "ftp" | "sftp" => url.has_host(),
    "mailto" | "tel" => !url.path().is_empty(),
    _ => false,
  })
}

fn can_preserve_link(url: &str) -> bool {
  can_open(url) || Url::parse(url) == Err(url::ParseError::RelativeUrlWithoutBase)
}

fn text_reference(body: &str) -> BTreeMap<String, String> {
  let (title, rest) = body.split_once('\n').unwrap_or((body, ""));
  let mut reference = BTreeMap::from([
    ("type".into(), "url".into()),
    ("url".into(), format!("{TEXT_NOTE_URL}{}", encode_uri(body))),
    ("title".into(), title.to_string()),
  ]);
  if !rest.is_empty() {
    reference.insert("description".into(), rest.to_string());
  }
  reference
}

fn parse_reference(body: &str) -> BTreeMap<String, String> {
  if let Ok(mut reference) = serde_json::from_str::<BTreeMap<String, String>>(body) {
    for field in ["url", "favicon"] {
      if let Some(value) = reference.get_mut(field)
        && !value.contains(':')
        && value.contains('%')
      {
        *value = decode_uri(value);
      }
    }
    let kind = reference.get("type").map(String::as_str);
    let valid = match kind {
      Some("doc") => reference.get("docId").is_some_and(|value| !value.is_empty()),
      Some("attachment") => ["artifactId", "blobId"]
        .iter()
        .any(|field| reference.get(*field).is_some_and(|value| !value.is_empty())),
      Some("url") => reference
        .get("url")
        .is_some_and(|value| can_open(value) || value.starts_with(TEXT_NOTE_URL)),
      _ => false,
    };
    if valid {
      if reference.get("favicon").is_some_and(|value| !can_open(value)) {
        reference.remove("favicon");
      }
      return reference;
    }
  }
  let mut reference = text_reference(body);
  let links: HashSet<_> = events(body)
    .filter_map(|(event, _)| match event {
      Event::Start(Tag::Link { dest_url, .. }) if can_open(&dest_url) => Some(dest_url.into_string()),
      _ => None,
    })
    .collect();
  if links.len() == 1 {
    reference.insert("url".into(), links.into_iter().next().unwrap());
  }
  reference
}

fn read_texts(doc: &Doc) -> Result<Vec<Text>, ParseError> {
  Ok(
    doc
      .get_map("blocks")?
      .values()
      .filter_map(|value| value.to_map())
      .flat_map(|block| {
        block
          .entries()
          .filter(|(key, _)| *key == "prop:text" || is_table_cell(key))
          .filter_map(|(_, value)| value.to_text())
          .collect::<Vec<_>>()
      })
      .collect(),
  )
}

pub(super) fn is_table_cell(key: &str) -> bool {
  key.starts_with("prop:cells.") && key.ends_with(".text")
}

fn update_text(
  mut text: Text,
  mut replacements: impl FnMut(&str, &TextAttributes) -> Vec<(Range<usize>, String, TextAttributes)>,
) -> Result<(), ParseError> {
  let mut ops = Vec::new();
  let mut retain = 0;
  for op in text.to_delta() {
    let TextDeltaOp::Insert { insert, format } = op else {
      continue;
    };
    let TextInsert::Text(value) = insert else {
      if let TextInsert::Embed(values) = insert {
        retain += values.len() as u64;
      }
      continue;
    };
    let attributes = format.unwrap_or_default();
    let mut start = 0;
    for (range, replacement, attributes) in replacements(&value, &attributes) {
      retain += value[start..range.start].encode_utf16().count() as u64;
      if retain != 0 {
        ops.push(TextDeltaOp::Retain { retain, format: None });
        retain = 0;
      }
      let delete = value[range.clone()].encode_utf16().count() as u64;
      if delete != 0 {
        ops.push(TextDeltaOp::Delete { delete });
      }
      ops.push(TextDeltaOp::Insert {
        insert: TextInsert::Text(replacement),
        format: Some(attributes),
      });
      start = range.end;
    }
    retain += value[start..].encode_utf16().count() as u64;
  }
  if !ops.is_empty() {
    text.apply_delta(&ops)?;
  }
  Ok(())
}

struct Markers {
  prefix: String,
  footnotes: Vec<Rc<Footnote>>,
  indexes: HashMap<Rc<Footnote>, usize>,
  references: usize,
}

impl Markers {
  fn new() -> Self {
    Self {
      prefix: format!("AFFINEFOOTNOTE{}X", Uuid::new_v4().simple()),
      footnotes: Vec::new(),
      indexes: HashMap::new(),
      references: 0,
    }
  }

  fn add(&mut self, note: Rc<Footnote>) -> String {
    self.references += 1;
    let index = *self.indexes.entry(Rc::clone(&note)).or_insert_with(|| {
      let index = self.footnotes.len();
      self.footnotes.push(note);
      index
    });
    self.token(index)
  }

  fn token(&self, index: usize) -> String {
    format!("{}{index}X", self.prefix)
  }

  fn find<'a>(&'a self, value: &'a str) -> impl Iterator<Item = (Range<usize>, &'a Footnote)> + 'a {
    value.match_indices(&self.prefix).filter_map(|(start, prefix)| {
      let index = &value[start + prefix.len()..];
      let end = index.find('X')?;
      let note = self.footnotes.get(index[..end].parse::<usize>().ok()?)?;
      Some((start..start + prefix.len() + end + 1, note.as_ref()))
    })
  }

  fn write(&self, doc: &Doc) -> Result<(), ParseError> {
    for mut block in doc.get_map("blocks")?.values().filter_map(|value| value.to_map()) {
      let cells = block
        .entries()
        .filter_map(|(key, value)| match value {
          Value::Any(Any::String(value)) if is_table_cell(key) && self.find(&value).next().is_some() => {
            Some((key.to_string(), value))
          }
          _ => None,
        })
        .collect::<Vec<_>>();
      for (key, value) in cells {
        let mut text = doc.create_text()?;
        block.insert(key, text.clone())?;
        text.insert(0, value)?;
      }
    }
    let mut restored = 0;
    for text in read_texts(doc)? {
      update_text(text, |value, attributes| {
        if let Some((note, count)) = inline_footnote(value, attributes)
          && self.indexes.contains_key(&note)
        {
          restored += count;
          return Vec::new();
        }
        self
          .find(value)
          .map(|(range, note)| {
            restored += 1;
            let mut attributes = attributes.clone();
            attributes.insert(
              "footnote".into(),
              Any::from(serde_json::to_value(note).expect("Footnote contains only strings")),
            );
            (range, " ".into(), attributes)
          })
          .collect()
      })?;
    }
    if restored != self.references {
      return Err(ParseError::ParserError(
        "Markdown footnote could not be written to an editable block".into(),
      ));
    }
    Ok(())
  }
}

fn inline_footnote(value: &str, attributes: &TextAttributes) -> Option<(Footnote, usize)> {
  let note = serde_json::to_value(attributes.get("footnote")?)
    .and_then(serde_json::from_value::<Footnote>)
    .ok()?;
  let count = if value.bytes().all(|byte| byte == b' ') {
    value.len()
  } else {
    1
  };
  Some((note, count))
}

fn project(doc: &Doc, mut marker: impl FnMut(Footnote, usize) -> Option<String>) -> Result<bool, ParseError> {
  let mut changed = false;
  for text in read_texts(doc)? {
    update_text(text, |value, attributes| {
      let Some((note, count)) = inline_footnote(value, attributes) else {
        return Vec::new();
      };
      let Some(replacement) = marker(note, count) else {
        return Vec::new();
      };
      changed = true;
      let mut attributes = attributes.clone();
      attributes.remove("footnote");
      vec![(0..value.len(), replacement, attributes)]
    })?;
  }
  Ok(changed)
}

struct ResolvedLink<'a> {
  range: Range<usize>,
  kind: LinkType,
  destination: CowStr<'a>,
  title: CowStr<'a>,
}

fn footnote_size_error() -> ParseError {
  ParseError::ParserError("Markdown footnotes exceed the document size limit".into())
}

fn resolve_links(markdown: &str, body: Range<usize>, links: &[ResolvedLink<'_>]) -> Result<String, ParseError> {
  let mut result = String::new();
  let mut offset = body.start;
  let first_link = links.partition_point(|link| link.range.start < body.start);
  for link in links[first_link..]
    .iter()
    .take_while(|link| link.range.start < body.end)
  {
    let range = &link.range;
    if range.start < offset || range.end > body.end {
      continue;
    }
    let original = &markdown[range.clone()];
    let caption = if link.kind == LinkType::Reference {
      let Some((caption, _)) = original.rsplit_once("][") else {
        continue;
      };
      &original[..caption.len() + 1]
    } else {
      original.strip_suffix("[]").unwrap_or(original)
    };
    let escape = |value: &str| value.replace('\\', "\\\\").replace('&', "&amp;");
    let destination = escape(&link.destination).replace('<', "&lt;").replace('>', "&gt;");
    let title = if link.title.is_empty() {
      String::new()
    } else {
      format!(" \"{}\"", escape(&link.title).replace('"', "\\\""))
    };
    if result.len() + range.start - offset + caption.len() + destination.len() + title.len() + 4 > MAX_MARKDOWN_BYTES {
      return Err(footnote_size_error());
    }
    result.push_str(&markdown[offset..range.start]);
    result.push_str(&format!("{caption}(<{destination}>{title})"));
    offset = range.end;
  }
  result.push_str(&markdown[offset..body.end]);
  if result.len() > MAX_MARKDOWN_BYTES {
    return Err(footnote_size_error());
  }
  Ok(result)
}

fn prepare(markdown: &str) -> Result<(String, Markers), ParseError> {
  if markdown.len() > MAX_MARKDOWN_BYTES {
    return Err(ParseError::ParserError(
      "Markdown exceeds the document size limit".into(),
    ));
  }
  let mut markers = Markers::new();
  let mut definitions = HashMap::new();
  let mut definition_ranges = Vec::new();
  let mut references = Vec::new();
  let mut links = Vec::new();
  for (event, range) in events(markdown) {
    match event {
      Event::Start(Tag::FootnoteDefinition(label)) => {
        definition_ranges.push(range.clone());
        definitions.entry(normalize(&label)).or_insert(range);
      }
      Event::FootnoteReference(label) => references.push((label, range)),
      Event::Start(Tag::Link {
        link_type,
        dest_url,
        title,
        ..
      }) if matches!(
        link_type,
        LinkType::Reference | LinkType::Collapsed | LinkType::Shortcut
      ) && can_preserve_link(&dest_url) =>
      {
        let mut range = range;
        if link_type == LinkType::Collapsed && markdown[range.end..].starts_with("[]") {
          range.end += 2;
        }
        links.push(ResolvedLink {
          range,
          kind: link_type,
          destination: dest_url,
          title,
        });
      }
      _ => {}
    }
  }
  let mut parsed = HashMap::new();
  let mut removals = HashSet::new();
  let mut edits = Vec::new();
  definition_ranges.sort_unstable_by_key(|range| range.start);
  links.sort_unstable_by_key(|link| link.range.start);
  let mut expanded_definitions = 0;
  for (label, range) in references {
    let previous = definition_ranges.partition_point(|definition| definition.start <= range.start);
    if previous > 0 && definition_ranges[previous - 1].contains(&range.start) {
      continue;
    }
    let id = normalize(&label);
    let Some(definition) = definitions.get(&id) else {
      continue;
    };
    let Some((label_prefix, _)) = markdown[definition.clone()].split_once("]:") else {
      continue;
    };
    let (note, cost) = match parsed.entry(id) {
      Entry::Occupied(entry) => entry.into_mut(),
      Entry::Vacant(entry) => {
        let body = resolve_links(
          markdown,
          definition.start + label_prefix.len() + 2..definition.end,
          &links,
        )?;
        let body = body
          .lines()
          .map(|line| {
            line
              .strip_prefix("    ")
              .or_else(|| line.strip_prefix('\t'))
              .unwrap_or(line)
          })
          .collect::<Vec<_>>()
          .join("\n");
        let note = Rc::new(Footnote {
          label: label.into_string(),
          reference: parse_reference(body.trim()),
        });
        let cost = note.label.len()
          + note
            .reference
            .iter()
            .map(|(key, value)| key.len() + value.len())
            .sum::<usize>();
        entry.insert((note, definition.len().max(cost)))
      }
    };
    expanded_definitions += *cost;
    if expanded_definitions > MAX_MARKDOWN_BYTES {
      return Err(footnote_size_error());
    }
    edits.push((range, markers.add(Rc::clone(note))));
    if removals.insert(definition.start) {
      edits.push((definition.clone(), String::new()));
    }
  }
  edits.sort_unstable_by_key(|(range, _)| range.start);
  let mut result = String::with_capacity(markdown.len());
  let mut offset = 0;
  for (range, value) in edits {
    if range.start < offset {
      continue;
    }
    result.push_str(&markdown[offset..range.start]);
    result.push_str(&value);
    offset = range.end;
  }
  result.push_str(&markdown[offset..]);
  Ok((result, markers))
}

fn markdown_definition(note: &Footnote) -> String {
  if let Some(url) = note
    .reference
    .get("url")
    .and_then(|url| url.strip_prefix(TEXT_NOTE_URL))
  {
    let body = decode_uri(url);
    if text_reference(&body) == note.reference
      && !events(&body).any(|(event, _)| matches!(event, Event::Html(_) | Event::InlineHtml(_)))
    {
      return body.replace('\n', "\n    ");
    }
  }
  let mut reference = note.reference.clone();
  for field in ["url", "favicon"] {
    if let Some(value) = reference.get_mut(field) {
      *value = encode_uri(value);
    }
  }
  serde_json::to_string(&reference)
    .expect("Footnote contains only strings")
    .replace('<', "\\u003c")
}

fn restore_markdown(markdown: &str, markers: &Markers) -> String {
  let mut names: HashSet<_> = events(markdown)
    .filter_map(|(event, _)| match event {
      Event::Start(Tag::FootnoteDefinition(label)) => Some(normalize(&label)),
      _ => None,
    })
    .collect();
  let mut definitions: Vec<(&Footnote, String)> = Vec::new();
  let mut indexes: HashMap<&Footnote, usize> = HashMap::new();
  let mut result = String::with_capacity(markdown.len());
  let mut offset = 0;
  let mut fallback = 1;
  for (range, note) in markers.find(markdown) {
    result.push_str(&markdown[offset..range.start]);
    let label = if let Some(&index) = indexes.get(note) {
      &definitions[index].1
    } else {
      let mut label = note.label.clone();
      if label.trim().is_empty()
        || label
          .chars()
          .any(|character| character.is_control() || "[]\\|<>".contains(character))
        || !names.insert(normalize(&label))
      {
        loop {
          label = format!("footnote-{fallback}");
          fallback += 1;
          if names.insert(label.clone()) {
            break;
          }
        }
      }
      indexes.insert(note, definitions.len());
      definitions.push((note, label));
      &definitions.last().unwrap().1
    };
    result.push_str(&format!("[^{label}]"));
    offset = range.end;
  }
  result.push_str(&markdown[offset..]);
  if !definitions.is_empty() {
    result.truncate(result.trim_end_matches('\n').len());
    result.push_str("\n\n");
    for (note, label) in definitions {
      result.push_str(&format!("[^{label}]: {}\n", markdown_definition(note)));
    }
  }
  result
}

pub(super) fn read(
  binary: Vec<u8>,
  id: String,
  ai_editable: bool,
  url_prefix: Option<String>,
) -> Result<MarkdownResult, ParseError> {
  let has_footnotes = binary.windows(b"footnote".len()).any(|window| window == b"footnote");
  let has_images = binary
    .windows(b"inlineImage".len())
    .any(|window| window == b"inlineImage");
  if !has_footnotes && !has_images {
    return affine_doc_loader::parse_doc_to_markdown(binary, id, ai_editable, url_prefix);
  }
  let doc = Doc::try_from_binary_v1(&binary)?;
  let mut markers = Markers::new();
  if has_footnotes {
    project(&doc, |note, count| {
      let token = markers.add(Rc::new(note));
      Some(token.repeat(count))
    })?;
  }
  let mut images = Vec::new();
  let image_prefix = format!("AFFINEIMAGE{}X", Uuid::new_v4().simple());
  let workspace_id = url_prefix
    .as_deref()
    .and_then(|prefix| prefix.strip_prefix("/workspace/"));
  if has_images {
    for text in read_texts(&doc)? {
      update_text(text, |value, attributes| {
        let Some(Any::Object(image)) = attributes.get("inlineImage") else {
          return Vec::new();
        };
        let Some(Any::String(source_id)) = image.get("sourceId") else {
          return Vec::new();
        };
        if source_id.is_empty()
          || !source_id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
        {
          return Vec::new();
        }
        let alt = match image.get("alt") {
          Some(Any::String(alt)) => alt
            .replace(['\n', '\r'], " ")
            .replace('\\', "\\\\")
            .replace('[', "\\[")
            .replace(']', "\\]")
            .replace('|', "\\|"),
          _ => String::new(),
        };
        let url = match workspace_id {
          Some(id) => format!("/api/workspaces/{}/blobs/{source_id}", encode_uri(id)),
          None => format!("blob://{source_id}"),
        };
        let marker = format!("{image_prefix}{}X", images.len());
        images.push((marker.clone(), format!("![{alt}]({url})")));
        vec![(0..value.len(), marker, TextAttributes::new())]
      })?;
    }
  }
  if markers.references == 0 && images.is_empty() {
    return affine_doc_loader::parse_doc_to_markdown(binary, id, ai_editable, url_prefix);
  }
  let mut result = affine_doc_loader::parse_doc_to_markdown(doc.encode_update_v1()?, id, ai_editable, url_prefix)?;
  result.markdown = restore_markdown(&result.markdown, &markers);
  for (marker, image) in images {
    result.markdown = result.markdown.replace(&marker, &image);
  }
  Ok(result)
}

pub(super) fn create(title: &str, markdown: &str, id: &str) -> Result<Vec<u8>, ParseError> {
  if !markdown.contains("[^") {
    return affine_doc_loader::build_full_doc(title, markdown, id);
  }
  let (markdown, markers) = prepare(markdown)?;
  let binary = affine_doc_loader::build_full_doc(title, &markdown, id)?;
  if markers.footnotes.is_empty() {
    return Ok(binary);
  }
  let doc = Doc::try_from_binary_v1(binary)?;
  markers.write(&doc)?;
  Ok(doc.encode_update_v1()?)
}

pub(super) fn update(binary: &[u8], markdown: &str, id: &str) -> Result<Vec<u8>, ParseError> {
  if !markdown.contains("[^") {
    return affine_doc_loader::update_doc(binary, markdown, id);
  }
  let (markdown, markers) = prepare(markdown)?;
  if markers.footnotes.is_empty() {
    return affine_doc_loader::update_doc(binary, &markdown, id);
  }
  let mut doc = Doc::try_from_binary_v1(binary)?;
  let before = doc.get_state_vector();
  let delta = if binary.windows(b"footnote".len()).any(|window| window == b"footnote") {
    let mut projection = Doc::try_from_binary_v1(binary)?;
    if project(&projection, |note, count| {
      markers
        .indexes
        .get(&note)
        .map(|&index| markers.token(index).repeat(count))
    })? {
      let projected = projection.get_state_vector();
      let hidden = projection
        .get_delete_sets()
        .iter()
        .map(|(&client, ranges)| {
          let mut ranges: Vec<_> = ranges.into_iter().collect();
          ranges.sort_unstable_by_key(|range| range.start);
          (client, ranges)
        })
        .collect();
      let delta = affine_doc_loader::update_doc(&projection.encode_update_v1()?, &markdown, id)?;
      projection.apply_update_from_binary_v1(&delta)?;
      rebase_projection_delta(delta, &before, &projected, &hidden, projection.get_state_vector())?
    } else {
      affine_doc_loader::update_doc(binary, &markdown, id)?
    }
  } else {
    affine_doc_loader::update_doc(binary, &markdown, id)?
  };
  doc.apply_update_from_binary_v1(delta)?;
  markers.write(&doc)?;
  Ok(doc.encode_state_as_update_v1(&before)?)
}

fn rebase_projection_delta(
  delta: Vec<u8>,
  original: &StateVector,
  projected: &StateVector,
  hidden: &HashMap<u64, Vec<Range<u64>>>,
  after: StateVector,
) -> Result<Vec<u8>, ParseError> {
  let mut update = Update::decode_v1(delta)?;
  let mut remaining = Doc::new().get_delete_sets();
  for (client, mut range) in update.delete_set_iter(after) {
    let clock = original.get(&client);
    if projected.get(&client) > clock {
      range.end = range.end.min(clock);
    }
    if let Some(excluded) = hidden.get(&client) {
      for excluded in excluded {
        if excluded.start >= range.end {
          break;
        }
        if range.start < excluded.start {
          remaining.add_range(client, range.start..excluded.start);
        }
        range.start = range.start.max(excluded.end);
      }
    }
    if !range.is_empty() {
      remaining.add_range(client, range);
    }
  }
  let mut binary = update.encode_v1()?;
  if binary.pop() != Some(0) {
    return Err(ParseError::InvalidBinary);
  }
  let mut encoder = RawEncoder::default();
  remaining.write(&mut encoder)?;
  binary.extend(encoder.into_inner());
  Ok(binary)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn notes(binary: &[u8]) -> Vec<Footnote> {
    let doc = Doc::try_from_binary_v1(binary).unwrap();
    read_texts(&doc)
      .unwrap()
      .into_iter()
      .flat_map(|text| text.to_delta())
      .flat_map(|op| {
        let TextDeltaOp::Insert {
          insert: TextInsert::Text(value),
          format: Some(attributes),
        } = op
        else {
          return Vec::new();
        };
        let Some(footnote) = attributes.get("footnote") else {
          return Vec::new();
        };
        let note: Footnote = serde_json::from_value(serde_json::to_value(footnote).unwrap()).unwrap();
        assert!(value.bytes().all(|byte| byte == b' '));
        vec![note; value.len()]
      })
      .collect()
  }

  fn exported(binary: &[u8]) -> String {
    read(binary.to_vec(), "doc".into(), false, None).unwrap().markdown
  }

  #[test]
  fn exports_workspace_images_in_table_cells() {
    let binary = create("Title", "| Image |\n| --- |\n| marker |", "doc").unwrap();
    let doc = Doc::try_from_binary_v1(binary).unwrap();
    let mut table = doc
      .get_map("blocks")
      .unwrap()
      .values()
      .filter_map(|value| value.to_map())
      .find(|block| block.entries().any(|(key, _)| is_table_cell(key)))
      .unwrap();
    let cell = table
      .entries()
      .find_map(|(key, value)| match value {
        Value::Any(Any::String(text)) if is_table_cell(key) && text == "marker" => Some(key.to_string()),
        _ => None,
      })
      .unwrap();
    let mut image = doc.create_text().unwrap();
    image
      .apply_delta(&[TextDeltaOp::Insert {
        insert: TextInsert::Text(" ".into()),
        format: Some(
          [(
            "inlineImage".into(),
            Any::from(serde_json::json!({ "sourceId": "picture", "alt": "Example" })),
          )]
          .into(),
        ),
      }])
      .unwrap();
    table.insert(cell, image).unwrap();
    let rendered = read(
      doc.encode_update_v1().unwrap(),
      "doc".into(),
      false,
      Some("/workspace/sample".into()),
    )
    .unwrap();
    assert!(
      rendered
        .markdown
        .contains("![Example](/api/workspaces/sample/blobs/picture)")
    );
  }

  #[test]
  fn creates_and_preserves_native_footnotes_during_edits() {
    let original = "본문 😀[^1][^1] 뒤에 이어 쓴다.\n\n기존 문단.\n\n[^1]: 각주 원문 %+\n\n    다음 문장.\n";
    let binary = create("Title", original, "doc").unwrap();
    let before = notes(&binary);
    assert_eq!(before.len(), 2);
    assert_eq!(before[0], before[1]);
    assert_eq!(before[0].reference["title"], "각주 원문 %+");
    assert_eq!(before[0].reference["description"], "\n다음 문장.");
    let markdown = exported(&binary);
    assert!(markdown.contains("본문 😀[^1][^1] 뒤에 이어 쓴다."));
    assert_eq!(markdown.matches("[^1]:").count(), 1);
    assert!(markdown.contains("각주 원문 %+"));
    assert!(markdown.contains("다음 문장."));
    let updated = markdown
      .replace("기존 문단.", "새 문단.")
      .replace("뒤에 이어 쓴다.", "본문을 바꾼다.");
    let delta = update(&binary, &updated, "doc").unwrap();
    let mut doc = Doc::try_from_binary_v1(binary).unwrap();
    doc.apply_update_from_binary_v1(delta).unwrap();
    let binary = doc.encode_update_v1().unwrap();
    assert_eq!(notes(&binary), before);
    assert!(exported(&binary).contains("본문 😀[^1][^1] 본문을 바꾼다."));
    assert!(exported(&binary).contains("새 문단."));
  }

  #[test]
  fn preserves_document_and_url_references_across_markdown() {
    let input = concat!(
      "See[^doc-1] and [^site].\n\n",
      "[^doc-1]: {\"type\":\"doc\",\"docId\":\"other\",\"title\":\"Document\"}\n",
      "[^site]: [Primary source](https://example.com/a%20b?q=one+two) and its explanation.\n",
    );
    let binary = create("Title", input, "doc").unwrap();
    let expected = notes(&binary);
    assert_eq!(expected.len(), 2);
    assert_eq!(expected[0].reference["docId"], "other");
    assert_eq!(expected[1].reference["url"], "https://example.com/a%20b?q=one+two");
    let markdown = exported(&binary);
    assert!(markdown.contains("its explanation"));
    assert_eq!(notes(&create("Title", &markdown, "doc").unwrap()), expected);
  }

  #[test]
  fn creates_footnotes_in_table_cells_and_preserves_code_examples() {
    let markdown = concat!(
      "| Name |\n| --- |\n| Cell[^note] |\n\n",
      "`[^note]`\n\n",
      "```md\n[^note]: Example.\n```\n\n",
      "[^note]: Actual note.\n",
    );
    let binary = create("Title", markdown, "doc").unwrap();
    assert_eq!(notes(&binary).len(), 1);
    let markdown = exported(&binary);
    assert!(markdown.contains("Cell[^note]"));
    assert!(markdown.contains("`[^note]`"));
    assert!(markdown.contains("[^note]: Example."));
    assert!(markdown.contains("[^note]: Actual note."));
  }

  #[test]
  fn preserves_unchanged_footnote_text_objects() {
    let input = "첫 문단의 글자[^1].\n\n두 번째 문단.\n\n[^1]: 설명.\n";
    let binary = create("Title", input, "doc").unwrap();
    let mut doc = Doc::try_from_binary_v1(&binary).unwrap();
    let unchanged = read_texts(&doc)
      .unwrap()
      .into_iter()
      .find(|text| text.to_string().contains("첫 문단"))
      .unwrap();
    let before = unchanged.to_delta();
    let edited = exported(&binary).replace("두 번째 문단.", "고친 문단.");
    let delta = update(&binary, &edited, "doc").unwrap();
    doc.apply_update_from_binary_v1(delta).unwrap();
    let current = read_texts(&doc)
      .unwrap()
      .into_iter()
      .find(|text| text.to_string().contains("첫 문단"))
      .unwrap();
    assert_eq!(current, unchanged);
    assert_eq!(current.to_delta(), before);
    assert!(exported(&doc.encode_update_v1().unwrap()).contains("고친 문단."));
  }

  #[test]
  fn preserves_reference_links_and_korean_labels() {
    let input = concat!(
      "문단[^출처]과 [^메일].\n\n",
      "[^출처]: [Documentation][handbook].\n",
      "[^메일]: [Send mail](mailto:docs@example.com).\n\n",
      "[handbook]: https://example.com/handbook?q=one&amp;amp;two\n",
    );
    let binary = create("Title", input, "doc").unwrap();
    let markdown = exported(&binary);
    assert!(markdown.contains("문단[^출처]과 [^메일]"));
    let resolved = notes(&binary);
    assert_eq!(
      resolved[0].reference["url"],
      "https://example.com/handbook?q=one&amp;two"
    );
    assert_eq!(resolved[1].reference["url"], "mailto:docs@example.com");
    assert_eq!(notes(&create("Title", &markdown, "doc").unwrap()), resolved);
    let input = concat!(
      "Read[^1] and [^2].\n\n",
      "[^1]: [Docs][].\n",
      "[^2]: [Manual][local] and [Workspace][affine].\n\n",
      "[Docs]: https://example.com/docs\n",
      "[local]: ../handbook/intro.md\n",
      "[affine]: /workspace/sample/doc-id\n",
    );
    let binary = create("Title", input, "doc").unwrap();
    let markdown = exported(&binary);
    assert_eq!(notes(&binary)[0].reference["url"], "https://example.com/docs");
    assert!(markdown.contains("[Manual](<../handbook/intro.md>)"));
    assert!(markdown.contains("[Workspace](</workspace/sample/doc-id>)"));
    assert_eq!(notes(&create("Title", &markdown, "doc").unwrap()), notes(&binary));
  }

  #[test]
  fn limits_repeated_definitions_and_exports_html_as_text() {
    let amplified = format!("{}\n\n[^note]: {}", "[^note]".repeat(500), "a".repeat(3000));
    assert!(create("Title", &amplified, "doc").is_err());
    let resolved_link = format!(
      "{}\n\n[^note]: [Documentation][handbook]\n\n[handbook]: https://example.com/{}",
      "[^note]".repeat(500),
      "a".repeat(3000)
    );
    assert!(create("Title", &resolved_link, "doc").is_err());
    let input = "See[^note].\n\n[^note]: <script>example</script>\n";
    let binary = create("Title", input, "doc").unwrap();
    let markdown = exported(&binary);
    assert!(!markdown.contains("<script>"));
    assert_eq!(notes(&create("Title", &markdown, "doc").unwrap()), notes(&binary));
  }
}
