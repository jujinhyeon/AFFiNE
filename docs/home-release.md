# 홈 위키 AFFiNE 릴리스

`home-release`는 홈 위키용 이미지를 만드는 브랜치다. 첫 기준은 AFFiNE 공식 안정판 `v0.27.4`다. 업스트림은 `toeverything/AFFiNE`의 공식 릴리스 태그에서 확인한다. GitHub의 `release` 브랜치와 공식 릴리스 태그는 각자의 이력을 갖는다. [공식 릴리스](https://github.com/toeverything/AFFiNE/releases)

기능 브랜치와 업스트림 갱신 브랜치는 `origin/home-release`에서 시작한다. 각 변경을 병합 커밋으로 남긴다. GitHub의 `Preserve home release history` 규칙은 `home-release`의 강제 푸시와 삭제를 막는다. [브랜치 규칙](https://github.com/jujinhyeon/AFFiNE/rules/29354268)

## 업스트림 반영

1. `git fetch origin home-release`와 `git fetch upstream tag <새 태그>`를 실행한다. GitHub 릴리스 태그와 가져온 커밋을 대조한다.
2. `git merge-base --is-ancestor <마지막 반영 태그> <새 태그>`로 계보를 확인한다. 이력이 갈라져 있으면 공식 릴리스 노트의 대상 브랜치와 변경 범위를 확인한다.
3. `git switch -c sync/<새 태그> origin/home-release`로 갱신 브랜치를 만든다. `git merge --no-ff <새 태그>`로 병합한다. 안정판 전에 개별 수정이 필요하면 갱신 브랜치에서 `git cherry-pick -x <업스트림 커밋>`으로 원본 커밋을 남긴다.
4. ARM64 이미지 빌드, 마이그레이션, 로그인, 문서·첨부와 MCP 흐름을 확인한다. 업스트림을 병합했다면 `git show --no-patch --format=%P HEAD`에서 기존 릴리스와 새 업스트림 태그의 부모 커밋을 대조한다.
5. 업스트림 태그를 병합한 갱신 브랜치는 `home-release`로 빠른 병합한다. 개별 패치나 기능 브랜치는 `git merge --no-ff <브랜치>`로 병합한다. `git push origin home-release`로 GitHub에 반영한다.

## 운영 배포

검증한 `home-release` 커밋을 이미지 빌드 기준으로 삼는다. ARM64 이미지를 NAS Registry에 올린 뒤 등록된 다이제스트를 확인한다. GitOps의 `apps/k3s-1/wiki/affine.yaml`에서 새 다이제스트를 지정한다. Flux가 위키에 적용한 Git 커밋, HelmRelease 준비 상태와 마이그레이션 결과를 확인한다. [GitOps의 AFFiNE 배포 선언](https://github.com/jujinhyeon/gitops/blob/main/apps/k3s-1/wiki/affine.yaml)
