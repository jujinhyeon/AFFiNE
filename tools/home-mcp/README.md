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

## 로컬 파일 업로드

브리지 설정 파일과 같은 디렉터리에 `uploads` 디렉터리를 만든다. 소유자만 접근하도록 권한을 0700으로 지정한다. 올릴 파일을 이 디렉터리에 복사한다.

`upload_file`에 워크스페이스, 문서 ID, 파일 이름을 전달한다.

```json
{ "workspace": "personal", "page": "문서 ID", "name": "model.glb" }
```

브리지가 SHA-256을 계산하고 업로드 티켓을 받아 파일을 전송한다. 크기는 1바이트부터 100MiB까지 허용한다. 하위 경로, 숨김 파일, 심볼릭 링크, 하드 링크는 거부한다. 브리지는 전송 후에도 로컬 파일을 보존한다.

응답의 `url`을 문서에 넣으려면 `update_document`에 최신 `baseRevision`과 수정한 본문을 전달한다. 업로드만으로 문서 본문이 바뀌지는 않는다. 첨부 URL에는 워크스페이스의 기존 공유 설정이 적용된다.

전송 중 연결이 끊기거나 서버가 5xx를 반환하면 `unconfirmed: true` 오류가 올 수 있다. 다시 전송하기 전에 로그인한 위키에서 `checkUrl`로 파일을 받아 `sha256`과 대조한다. 이 URL은 파일 저장 여부를 확인할 때만 쓴다.

## AFFiNE 문서에서 HTML 미리보기

에이전트가 만든 HTML을 문서 안에서 바로 보려면 `update_document_blocks`의 `edits`에 다음 항목을 넣는다. `html`에는 마크다운 코드 울타리 없이 HTML 원문을 넣는다.

```json
{
  "type": "insert_html",
  "html": "<!DOCTYPE html><html><body><h1>미리보기</h1></body></html>"
}
```

노트 바로 아래에 있는 블록의 ID를 `afterBlockId`에 지정하면 해당 블록 뒤에 추가한다. 생략하면 첫 번째 노트 끝에 추가한다. 문서에 노트가 없으면 삽입할 수 없다. AFFiNE는 HTML 코드 블록의 미리보기를 켜고 소스와 미리보기 전환 기능을 제공한다.

`read_document_block`으로 원문과 미리보기 상태를 확인한다. 수정할 때는 `update_html`에 기존 `blockId`와 새 `html`을 넣는다. 수정하면 블록이 펼쳐지고 미리보기가 다시 켜진다.

기본 미리보기는 `affine.run`에서 불러온 프레임에 HTML을 전달한다. 신뢰하는 HTML만 사용한다. 인증 정보와 비공개 자료는 넣지 않는다.

## 첨부 파일을 사용하는 사용자 정의 아티팩트

`upload_file`로 UTF-8 HTML 파일과 장면, 이미지 등 필요한 파일을 각각 올린다. 응답의 `sha256`을 HTML의 `htmlId`와 첨부의 `id`에 넣는다. `read_document`에서 `includeBlockIds`와 `includeRevision`을 켜고 `update_document_blocks`에 최신 `baseRevision`을 전달한다.

다음 예시는 `edits` 배열에 넣을 항목이다. ID는 업로드 결과로 바꾼다.

```json
{
  "type": "insert_artifact",
  "artifact": {
    "title": "배선도",
    "htmlId": "<HTML SHA-256>",
    "assets": [{ "name": "room.glb", "id": "<GLB SHA-256>" }]
  }
}
```

- 문서 끝에 추가하려면 `afterBlockId`를 생략한다. 지정한 블록 뒤에 넣으려면 해당 ID를 사용한다.
- HTML 안에서 `await window.artifact.file('room.glb')`로 Blob을 받는다. Three.js에서는 이 Blob의 `arrayBuffer()`를 `GLTFLoader.parseAsync`에 전달한다. 이미지에는 `<img data-asset="room.png">`를 쓸 수 있다. `window.artifact.url(name)`으로 만든 임시 URL은 사용 후 `URL.revokeObjectURL`로 해제한다.
- 각 버전에 첨부를 최대 128개 등록한다. 첨부 이름에는 영문, 숫자, 밑줄, 하이픈과 첫 글자를 제외한 마침표를 사용한다. 파일이 없으면 `assets`에 빈 배열을 넣는다.
- 미리보기는 스크립트를 실행한다. 신뢰하는 HTML만 등록한다. 외부 스크립트와 네트워크 요청은 제한하므로 필요한 라이브러리를 HTML에 번들로 넣는다. 인증 정보나 서명 URL은 HTML에 넣지 않는다.
- `read_document_block`으로 버전을 읽는다. `update_artifact`에 `blockId`와 첨부 목록을 포함한 새 `artifact`를 전달한다. `restore_artifact`에 `blockId`와 1부터 시작하는 `version`을 넣으면 이전 내용을 최신 버전으로 복원한다. 현재 내용과 같으면 버전이 늘지 않는다.
- 아티팩트를 보존하기 위해 해당 문서의 Markdown 전체 교체를 막는다. 본문도 `update_document_blocks`로 수정한다.
