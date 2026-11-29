class ApiError(Exception):
    def __init__(
        self, status: int, code: str, message: str, *, details: list[dict] | None = None
    ):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.details = details


class ArtifactMissing(ApiError):
    def __init__(self):
        super().__init__(404, "artifact_missing", "Сохранённый файл недоступен")
