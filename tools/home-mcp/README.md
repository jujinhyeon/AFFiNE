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

`request_upload`는 파일의 이름, 바이트 수, SHA-256을 받는다. 결과의 URL에 `PUT`으로 파일을 보낸다. 요청에 기존 MCP 토큰의 `Authorization`, `Content-Type: application/octet-stream`, `X-Affine-Upload-Ticket` 헤더를 넣는다. 업로드 응답의 파일 URL을 문서에 추가한다.

자체 호스팅 서버에서 쓰기를 켜려면 `AFFINE_MCP_WRITE_ENABLED=true`와 워크스페이스별 읽기·쓰기 토큰이 필요하다.
