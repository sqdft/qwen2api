/**
 * Build one public entry for a model actually returned by Qwen.
 * Capabilities remain metadata and are never expanded into suffixed model aliases.
 */
const buildPublicModelData = (model) => {
    const modelData = JSON.parse(JSON.stringify(model))
    const upstreamModelID = String(model?.id || '')
    const displayModelID = String(model?.name || model?.id || '')

    modelData.id = upstreamModelID
    modelData.name = displayModelID
    modelData.upstream_id = upstreamModelID
    modelData.display_name = displayModelID
    return modelData
}

const buildDetectedModelList = (models = []) => {
    const seen = new Set()
    return models
        .filter(model => {
            const id = String(model?.id || '')
            if (!id || seen.has(id)) return false
            seen.add(id)
            return true
        })
        .map(buildPublicModelData)
}

module.exports = { buildDetectedModelList }
