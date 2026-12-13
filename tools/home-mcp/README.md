# 홈 위키 MCP 연결

Codex와 Claude Code에서 `node tools/home-mcp/bridge.mjs <설정 파일>`을 표준 입출력 MCP 서버로 등록한다. 설정 파일은 소유자만 읽을 수 있게 권한을 0600으로 정한다. 파일은 저장소 밖에 둔다.

```json
{
  "server": "https://wiki.example.com",
  "workspaces": {
    "personal": {
      "id": "<AFFiNE 워크스페이스 ID>",
      "token": "<해당 워크스페이스에서 발급한 MCP 토큰>"
    }
  }
}
```

`doc_search`에 `workspace`를 생략하면 설정한 워크스페이스를 검색한다. 검색 결과에서 `workspace`와 `doc_id`를 받아 문서를 읽는다. 서버가 검색을 거절하거나 실패한 워크스페이스는 `unavailableWorkspaces`에 표시한다.

문서를 바꿀 때는 `read_document`에 `includeRevision: true`를 넣는다. 결과의 `baseRevision`을 `update_document`에 전달한다. `REVISION_CONFLICT`가 오면 문서를 다시 읽고 수정분을 합친다.

`read_document`에 `includeBlockIds: true`를 넣으면 블록 ID가 표시된다. `read_document_block`으로 해당 블록의 서식과 표 크기를 읽는다. 표에서는 `cell`에 `row`와 `column`을 넣으면 셀 하나의 서식을 읽을 수 있다. 행과 열은 0부터 센다. 첫 행이 표 제목이면 이 행의 번호도 0이다.

`read_document`의 Markdown에서 표 셀은 일반 텍스트로 표시된다. 표 셀의 링크와 서식은 `read_document_block`에서 확인한다. 서식 있는 표를 변경하는 Markdown 전체 편집은 서버가 거절한다. 해당 표는 `update_document_blocks`로 편집한다.

블록 일부만 고치려면 `update_document_blocks`에 읽기 결과의 `baseRevision`과 변경 목록을 보낸다. 문단과 목록에는 `set_text`를 쓴다. 표 셀에는 `set_table_cell`을 쓴다. 각 텍스트 구간의 `runs`에는 `text`와 필요한 `link`, `bold`, `italic`, `underline`, `strike`, `code`, `footnote` 속성을 넣는다.

문단이나 목록에서 링크만 바꾸려면 `set_link`에 `start`, `length`, `url`을 넣는다. 텍스트 일부는 `replace_text`에 `start`, `length`, `runs`를 넣어 바꾼다. 위치와 길이는 UTF-16 단위다. 각주는 공백 한 글자와 `footnote`의 `label`, `title`로 적는다.

표 셀에서 같은 변경을 하려면 `cell`에 행과 열을 지정한다. 기존 문서 참조를 보존해야 하는 문단은 바꿀 범위를 지정한다. 편집 목록은 앞에서부터 적용한다. 자체 호스팅 위키의 요청 본문 한도는 2MiB다. 이 한도보다 큰 작업은 나누고, 저장할 때마다 새 리비전을 읽는다.

```json
{
  "workspace": "personal",
  "docId": "문서 ID",
  "baseRevision": "1786800000000",
  "edits": [
    {
      "type": "set_table_cell",
      "blockId": "표 블록 ID",
      "row": 1,
      "column": 0,
      "runs": [{ "text": "원문", "link": "https://example.com" }]
    }
  ]
}
```

같은 작업에서 이미지를 추가하려면 `insert_image`에 같은 워크스페이스로 올린 파일의 `sourceId`를 넣는다. 업로드 응답의 `sha256`을 `sourceId`로 쓸 수 있다. `afterBlockId`를 지정하면 그 블록 뒤에 이미지를 둔다. 기존 이미지는 `update_image`에 `blockId`와 바꿀 `sourceId` 또는 `caption`을 넣어 수정한다.

템플릿을 등록하거나 해제하려면 `read_document`에 `includeTemplate: true`를 넣는다. 읽은 `templateRevision`과 설정할 `isTemplate` 값을 `set_document_template`에 전달한다. 문서를 여러 개 복제하는 동작은 각 문서의 템플릿 속성과 별개다.

문서의 탐색기 아이콘을 이모지로 지정하려면 `read_document`에 `includeIcon: true`를 넣는다. 읽은 `iconRevision`과 이모지 하나를 `set_document_emoji`에 전달한다.

워크스페이스 관리자는 `read_workspace_organization`으로 `folders`, `collections`, `pinned_collections`를 읽는다. 읽은 `revision`을 `baseRevision`에 넣고 `update_workspace_organization`으로 해당 종류의 항목을 추가하거나 수정한다. 각 항목의 기존 ID를 쓰면 같은 항목을 수정한다.

`request_upload`는 파일의 이름, 바이트 수, SHA-256을 받는다. 결과의 URL에 `PUT`으로 파일을 보낸다. 요청에 기존 MCP 토큰의 `Authorization`, `Content-Type: application/octet-stream`, `X-Affine-Upload-Ticket` 헤더를 넣는다. 업로드 응답의 파일 URL을 문서에 추가한다.

자체 호스팅 서버에서 쓰기를 켜려면 `AFFINE_MCP_WRITE_ENABLED=true`와 워크스페이스별 읽기·쓰기 토큰이 필요하다.
