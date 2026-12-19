/* ---------- démarrage ---------- */
(async()=>{
  const to=setTimeout(()=>{if(!ALL.length)$('#status').textContent='Chargement lent…';document.documentElement.classList.remove('app-booting')},10000);
  try{
    const j=await window.VideothequeDB.getIndex();
    if(!j)throw new Error('Aucune base locale active. Ouvre Outils et importe ta sauvegarde complète (.jsonl.gz).');
    clearTimeout(to);
    build(j.films||[]);
    await loadKodiSnapshot();
    render();
  }catch(e){clearTimeout(to);$('#status').textContent='Les données ne sont pas encore disponibles ('+e.message+').'}
  route();
})();

