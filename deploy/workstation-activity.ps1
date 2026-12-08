function Test-WorkstationActive {
    param($State, $Funnel)
    return [bool]($State.runner.running -or $State.runner.awaitingApproval -or @($State.runner.queued).Count -gt 0 -or
        @($State.tasks | Where-Object status -in @('running', 'queued', 'awaiting_approval')).Count -gt 0 -or
        @($Funnel.claims).Count -gt 0)
}
