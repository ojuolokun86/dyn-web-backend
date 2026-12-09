const express = require('express');
const router = express.Router();
const db = require('../config/db');
const jwt = require('jsonwebtoken');
const { upload } = require('../config/multer'); // Import upload middleware from separate config
const { requireAdmin } = require('../middleware/auth');
const {
  assignPendingEntriesToEvent,
  syncEntriesForContender
} = require('../services/trophy-tracking');

// Admin verification middleware
const verifyAdmin = (req, res, next) => {
  try {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) {
      return res.status(401).json({
        success: false,
        error: 'No token provided'
      });
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded;
    next();
  } catch (err) {
    res.status(401).json({
      success: false,
      error: 'Invalid or expired token'
    });
  }
};

// Get contenders from active events, or include past events when requested.
router.get('/all-contenders', async (req, res) => {
  try {
    let eventsQuery = db
      .from('events')
      .select('*')
      .order('created_at', { ascending: false });

    if (req.query.includePast !== 'true') {
      eventsQuery = eventsQuery.not('status', 'in', '(closed,winner_announced)');
    }

    const { data: events, error: eventsError } = await eventsQuery;

    if (eventsError) {
      throw eventsError;
    }


    if (!events || events.length === 0) {
      return res.json({
        success: true,
        data: [],
        message: 'No active events found'
      });
    }

    // Get contenders for each selected event
    const allContendersWithEvents = [];
    
    for (const event of events) {
      const { data: contenders, error: contendersError } = await db
        .from('contenders')
        .select('id, name, description, class, country, picture, video, created_at')
        .eq('event_id', event.id)
        .order('created_at', { ascending: true });

      if (contendersError) throw contendersError;

      if (contenders && contenders.length > 0) {
        const { data: voteRecords, error: voteRecordsError } = await db
          .from('contender_vote_records')
          .select('contender_id')
          .eq('event_id', event.id);

        if (voteRecordsError) throw voteRecordsError;

        const voteCounts = (voteRecords || []).reduce((counts, vote) => {
          counts[vote.contender_id] = (counts[vote.contender_id] || 0) + 1;
          return counts;
        }, {});

        // Add event info to each contender
        const contendersWithEventInfo = contenders.map(contender => ({
          ...contender,
          total_votes: voteCounts[contender.id] || 0,
          event_name: event.name,
          event_id: event.id,
          event_status: event.status,
          event_ended_at: event.ended_at
        }));
        
        allContendersWithEvents.push(...contendersWithEventInfo);
      }
    }


    res.json({
      success: true,
      data: allContendersWithEvents
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Get event with contenders (public endpoint)
router.get('/with-contenders', async (req, res) => {
  try {
    // Get events that are not closed/winner_announced and have contenders
    const { data, error } = await db
      .from('events')
      .select(`
        *,
        contenders:event_id(count)
      `)
      .or('status.neq.closed,status.neq.winner_announced')
      .gte('contenders', 1)
      .order('created_at', { ascending: false })
      .limit(1)
      .single();


    if (error && error.code !== 'PGRST116') {
      throw error;
    }

    if (!data) {
      return res.json({
        success: true,
        data: null,
        message: 'No event with contenders at this time'
      });
    }

    res.json({
      success: true,
      data
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Get current active event (public endpoint)
router.get('/current', async (req, res) => {
  try {
    // First try to get the most recent event (not closed/winner_announced)
    const { data, error } = await db
      .from('events')
      .select('*')
      .or('status.neq.closed,status.neq.winner_announced')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();


    if (error && error.code !== 'PGRST116') {
      throw error;
    }

    if (!data) {
      return res.json({
        success: true,
        data: null,
        message: 'No active event at this time'
      });
    }

    res.json({
      success: true,
      data
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Get current event with draft or open status (public endpoint)
router.get('/current-draft-or-open', async (req, res) => {
  try {
    // Get the most recent event with status 'draft' or 'open'
    const { data: event, error } = await db
      .from('events')
      .select('*')
      .or('status.eq.draft,status.eq.open')
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    if (error && error.code !== 'PGRST116') {
      throw error;
    }

    if (!event) {
      return res.json({
        success: true,
        data: null,
        message: 'No draft or open event found'
      });
    }

    // Fetch contenders for this event
    const { data: contenders, error: contError } = await db
      .from('contenders')
      .select('*')
      .eq('event_id', event.id);

    if (contError) {
      throw contError;
    }

    event.contenders = contenders || [];

    // Fetch vote tables for this event
    const { data: voteTables, error: vtError } = await db
      .from('vote_tables')
      .select('*')
      .eq('event_id', event.id);

    if (vtError) {
      throw vtError;
    }

    event.vote_tables = voteTables || [];

    res.json({
      success: true,
      data: event
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Get homepage events (public) - upcoming event + banner info
router.get('/home', async (req, res) => {
  try {
    const { data: events, error } = await db
      .from('events')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;

    let upcoming = null;
    let bannerEvent = null;
    if (events && events.length) {
      upcoming = events.find(e => e.status === 'open') || events.find(e => e.status === 'draft') || null;

      const winnerEvents = events
        .filter(e => e.status === 'winner_announced')
        .sort((a, b) => {
          const aDate = new Date(a.ended_at || a.updated_at || a.created_at || 0).getTime();
          const bDate = new Date(b.ended_at || b.updated_at || b.created_at || 0).getTime();
          return bDate - aDate;
        });

      bannerEvent = winnerEvents[0] || null;
    }

    res.json({
      success: true,
      data: {
        upcoming,
        banner: bannerEvent
      }
    });
  } catch (error) {
    console.error('[events /home] failed to load events:', error);
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to load events'
    });
  }
});

// Search reusable people for the admin contender form
router.get('/contender-sources', verifyAdmin, async (req, res) => {
  try {
    const sourceType = req.query.type || 'all';
    const search = String(req.query.search || '').trim().toLowerCase();
    const sources = [];

    if (sourceType === 'all' || sourceType === 'previous') {
      const { data: contenders, error } = await db
        .from('contenders')
        .select('id, profile_id, name, description, class, country, email, picture, video, created_at')
        .order('created_at', { ascending: false })
        .limit(200);
      if (error) throw error;

      const seen = new Set();
      (contenders || []).forEach(contender => {
        const key = contender.profile_id || contender.id;
        if (seen.has(key)) return;
        seen.add(key);
        sources.push({
          source_type: 'previous',
          source_id: contender.id,
          profile_id: contender.profile_id || null,
          name: contender.name,
          description: contender.description || '',
          class: contender.class || '',
          country: contender.country || '',
          email: contender.email || '',
          picture: contender.picture || '',
          video: contender.video || ''
        });
      });
    }

    if (sourceType === 'all' || sourceType === 'hall_of_fame') {
      const { data: hallEntries, error } = await db
        .from('hall_of_fame_web')
        .select('id, profile_id, player_name, player_image, email, team_name, league, season')
        .order('created_at', { ascending: false })
        .limit(200);
      if (error) throw error;

      (hallEntries || []).forEach(entry => sources.push({
        source_type: 'hall_of_fame',
        source_id: entry.id,
        profile_id: entry.profile_id || null,
        name: entry.player_name,
        description: entry.team_name ? `Hall of Fame team: ${entry.team_name}` : '',
        class: entry.league || '',
        country: '',
        email: entry.email || '',
        picture: entry.player_image || '',
        video: ''
      }));
    }

    if (sourceType === 'all' || sourceType === 'user') {
      const { data: users, error } = await db
        .from('admins')
        .select('id, full_name, email, created_at')
        .eq('status', 'active')
        .order('created_at', { ascending: false })
        .limit(100);
      if (error) throw error;

      (users || []).forEach(user => sources.push({
        source_type: 'user',
        source_id: user.id,
        profile_id: null,
        name: user.full_name,
        description: '',
        class: '',
        country: '',
        email: user.email || '',
        picture: '',
        video: ''
      }));
    }

    const filtered = search
      ? sources.filter(source => [source.name, source.email, source.class, source.country]
        .some(value => String(value || '').toLowerCase().includes(search)))
      : sources;

    res.json({ success: true, data: filtered });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get all events (admin only)
router.get('/', verifyAdmin, async (req, res) => {
  try {
    const { data, error } = await db
      .from('events')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) {
      throw error;
    }

    res.json({
      success: true,
      data
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Get all announced event winners
router.get('/past-winners', async (req, res) => {
  try {
    const { data: events, error: eventsErr } = await db
      .from('events')
      .select('*')
      .eq('status', 'winner_announced')
      .order('ended_at', { ascending: false });

    
    if (eventsErr) {
      throw eventsErr;
    }

    if (!events || events.length === 0) {
      //
      return res.json({ success: true, data: [] });
    }

    
    // Get winner details for each event
    const pastWinners = [];

    for (const event of events) {
      if (!event.winner_id) {
        continue;
      }

      // Keep every announced winner so the homepage slideshow and Hall of Fame
      // remain a complete historical record.
      const { data: winner, error: winnerErr } = await db
        .from('contenders')
        .select('*')
        .eq('id', event.winner_id)
        .single();

      if (!winnerErr && winner) {
        pastWinners.push({
          event_id: event.id,
          event_name: event.name,
          winner_id: event.winner_id,
          winner_name: winner.name,
          winner_class: winner.class,
          winner_country: winner.country,
          winner_picture: winner.picture || '',
          winner_video: winner.video || '',
          winner_points: winner.total_points || 0,
          ended_at: event.ended_at,
          updated_at: event.updated_at
        });
      }
    }

    res.json({ success: true, data: pastWinners });
  } catch (err) {
    console.error('[events /past-winners] failed to load past winners:', err);
    res.status(500).json({ success: false, error: err.message || 'Failed to load past winners' });
  }
});

// Get specific event
router.get('/:id', async (req, res) => {
  try {
    const { data, error } = await db
      .from('events')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (error) throw error;

    if (!data) {
      return res.status(404).json({
        success: false,
        error: 'Event not found'
      });
    }

    res.json({
      success: true,
      data
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Create new event (admin only)
router.post('/', verifyAdmin, async (req, res) => {
  try {
    const { name, description, totalVotesAllowed } = req.body;
    const adminUsername = req.user.username;

    // Validate input
    if (!name || name.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Event name is required'
      });
    }

    // Check if event with same name exists
    const { data: existing } = await db
      .from('events')
      .select('id')
      .eq('name', name)
      .single();

    if (existing) {
      return res.status(400).json({
        success: false,
        error: 'Event with this name already exists'
      });
    }

    const { data, error } = await db
      .from('events')
      .insert({
        name: name.trim(),
        description: description || '',
        status: 'draft',
        total_votes_allowed: totalVotesAllowed || 1,
        created_by: adminUsername
      })
      .select()
      .single();

    if (error) throw error;

    const trophyAssignment = await assignPendingEntriesToEvent(data);

    res.status(201).json({
      success: true,
      message: trophyAssignment.issues.length
        ? `Event created; ${trophyAssignment.issues.length} trophy record(s) need attention.`
        : 'Event created successfully',
      data: { ...data, trophy_assignment: trophyAssignment }
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Open event (start voting)
router.put('/:id/open', verifyAdmin, async (req, res) => {
  try {
    // Get current event
    const { data: event, error: getError } = await db
      .from('events')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (getError) throw getError;

    if (!event) {
      return res.status(404).json({
        success: false,
        error: 'Event not found'
      });
    }

    if (event.status === 'open') {
      return res.status(400).json({
        success: false,
        error: 'Event is already open'
      });
    }

    // Close any other open events
    const { data: closedEvents, error: closeError } = await db
      .from('events')
      .update({ status: 'closed', ended_at: new Date().toISOString() })
      .eq('status', 'open');

    if (closeError) throw closeError;

    // Open this event
    const { data, error } = await db
      .from('events')
      .update({ 
        status: 'open'
      })
      .eq('id', req.params.id)
      .select()
      .single();

    if (error) {
      throw error;
    }

    res.json({
      success: true,
      message: 'Event opened successfully',
      data
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// Close event (stop voting)
router.put('/:id/close', verifyAdmin, async (req, res) => {
  try {
    const { data: event, error: getError } = await db
      .from('events')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (getError) throw getError;

    if (!event) {
      return res.status(404).json({
        success: false,
        error: 'Event not found'
      });
    }

    const { data, error } = await db
      .from('events')
      .update({
        status: 'closed',
        ended_at: new Date().toISOString()
      })
      .eq('id', req.params.id)
      .select()
      .single();

    if (error) throw error;

    res.json({
      success: true,
      message: 'Event closed',
      data
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Close event back to draft (revert from open)
router.put('/:id/close-to-draft', verifyAdmin, async (req, res) => {
  try {
    const { data: event, error: getError } = await db
      .from('events')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (getError) throw getError;

    if (!event) {
      return res.status(404).json({
        success: false,
        error: 'Event not found'
      });
    }

    if (event.status !== 'open') {
      return res.status(400).json({
        success: false,
        error: 'Only open events can be closed back to draft'
      });
    }

    const { data, error } = await db
      .from('events')
      .update({
        status: 'draft'
      })
      .eq('id', req.params.id)
      .select()
      .single();

    if (error) throw error;

    res.json({
      success: true,
      message: 'Event closed back to draft',
      data
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Announce winner
router.put('/:id/winner', verifyAdmin, async (req, res) => {
  try {
    const { winnerId } = req.body;
    const { data: event, error: eventError } = await db
      .from('events')
      .select('id, ended_at')
      .eq('id', req.params.id)
      .maybeSingle();

    if (eventError) throw eventError;
    if (!event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    if (!winnerId) {
      return res.status(400).json({
        success: false,
        error: 'Winner ID is required'
      });
    }

    // Verify contender exists
    const { data: contender, error: contenderError } = await db
      .from('contenders')
      .select('id')
      .eq('id', winnerId)
      .single();

    if (contenderError || !contender) {
      return res.status(404).json({
        success: false,
        error: 'Contender not found'
      });
    }

    const { data, error } = await db
      .from('events')
      .update({
        status: 'winner_announced',
        winner_id: winnerId,
        ended_at: event.ended_at || new Date().toISOString()
      })
      .eq('id', req.params.id)
      .select()
      .single();

    if (error) throw error;

    res.json({
      success: true,
      message: 'Winner announced',
      data
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Delete event (admin only)
router.delete('/:id', verifyAdmin, async (req, res) => {
  try {
    const { data: event, error: getError } = await db
      .from('events')
      .select('*')
      .eq('id', req.params.id)
      .single();

    if (getError) throw getError;

    if (!event) {
      return res.status(404).json({
        success: false,
        error: 'Event not found'
      });
    }

    // Delete dependent records explicitly to ensure cleanup even if DB lacks cascade constraints
    // 1) contender_vote_records (records of votes)
    const { error: delRecordsErr } = await db
      .from('contender_vote_records')
      .delete()
      .eq('event_id', req.params.id);

    if (delRecordsErr) throw delRecordsErr;

    // 2) vote_tables for this event
    const { error: delTablesErr } = await db
      .from('vote_tables')
      .delete()
      .eq('event_id', req.params.id);

    if (delTablesErr) throw delTablesErr;

    // 3) contenders for this event
    const { error: delContendersErr } = await db
      .from('contenders')
      .delete()
      .eq('event_id', req.params.id);

    if (delContendersErr) throw delContendersErr;

    // Finally delete the event
    const { error } = await db
      .from('events')
      .delete()
      .eq('id', req.params.id);

    if (error) throw error;

    res.json({
      success: true,
      message: 'Event deleted'
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// ===== VOTE TABLES MANAGEMENT =====
// Create vote tables for an event
router.post('/:id/vote-tables', verifyAdmin, async (req, res) => {
  try {
    const { voteTables } = req.body;
    const eventId = req.params.id;

    // Check if event is closed
    const eventCheck = await checkEventClosed(eventId);
    if (eventCheck.closed) {
      return res.status(400).json({ success: false, error: eventCheck.error });
    }

    if (!voteTables || !Array.isArray(voteTables)) {
      return res.status(400).json({
        success: false,
        error: 'voteTables array is required'
      });
    }

    // Verify event exists
    const { data: event, error: eventError } = await db
      .from('events')
      .select('id')
      .eq('id', eventId)
      .single();

    if (eventError || !event) {
      return res.status(404).json({
        success: false,
        error: 'Event not found'
      });
    }

    // Check existing vote tables for this event
    const { data: existingTables, error: existingError } = await db
      .from('vote_tables')
      .select('table_number, points_per_vote')
      .eq('event_id', eventId);

    if (existingError) {
      return res.status(500).json({ success: false, error: existingError.message || 'Error checking existing vote tables' });
    }

    if (existingTables && existingTables.length > 0) {
      return res.json({
        success: true,
        message: 'Vote tables already exist for this event',
        data: existingTables
      });
    }

    // Create vote tables
    const { data, error } = await db
      .from('vote_tables')
      .insert(voteTables.map(vt => ({
        event_id: eventId,
        table_number: vt.tableNumber,
        points_per_vote: vt.pointsPerVote
      })))
      .select();

    if (error) throw error;

    res.status(201).json({
      success: true,
      message: 'Vote tables created successfully',
      data
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Helper: Check if event is closed/winner_announced
async function checkEventClosed(eventId) {
  const { data: event, error } = await db
    .from('events')
    .select('status')
    .eq('id', eventId)
    .single();
  
  if (error || !event) return { closed: true, error: 'Event not found' };
  
  if (event.status === 'closed' || event.status === 'winner_announced') {
    return { closed: true, error: `Cannot modify event. Event is ${event.status}.` };
  }
  
  return { closed: false, status: event.status };
}
const { sendContenderNotification } = require('../services/email-service');

// Create contender for an event
router.post('/:id/contenders', verifyAdmin, async (req, res) => {
  try {
    const { name, description, class: className, country, email, profileId, sourceType, sourceId } = req.body;
    const eventId = req.params.id;
    const adminUsername = req.user.username;

    // Check if event is closed
    const eventCheck = await checkEventClosed(eventId);
    if (eventCheck.closed) {
      return res.status(400).json({
        success: false,
        error: eventCheck.error
      });
    }

    if (!name || name.trim().length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Contender name is required'
      });
    }

    // Verify event exists
    const { data: event, error: eventError } = await db
      .from('events')
      .select('id, name')
      .eq('id', eventId)
      .single();

    if (eventError || !event) {
      return res.status(404).json({
        success: false,
        error: 'Event not found'
      });
    }

    let profile;
    if (profileId) {
      const { data, error } = await db
        .from('contender_profiles')
        .select('*')
        .eq('id', profileId)
        .single();
      if (error || !data) return res.status(404).json({ success: false, error: 'Reusable profile not found' });
      profile = data;
    } else if (sourceType && sourceId) {
      const sourceTable = sourceType === 'hall_of_fame'
        ? 'hall_of_fame_web'
        : sourceType === 'user' ? 'admins' : 'contenders';
      const { data: source, error: sourceError } = await db
        .from(sourceTable)
        .select('*')
        .eq('id', sourceId)
        .single();
      if (sourceError || !source) return res.status(404).json({ success: false, error: 'Selected source record not found' });

      let linkedProfileId = source.profile_id;
      if (!linkedProfileId && sourceType === 'user') {
        const { data: linkedProfile, error: linkedProfileError } = await db
          .from('contender_profiles')
          .select('id')
          .eq('source_type', 'user')
          .eq('source_id', sourceId)
          .maybeSingle();
        if (linkedProfileError) throw linkedProfileError;
        linkedProfileId = linkedProfile?.id;
      }

      if (linkedProfileId) {
        const { data, error } = await db.from('contender_profiles').select('*').eq('id', linkedProfileId).single();
        if (error) throw error;
        profile = data;
      } else {
        const profileData = {
          source_type: sourceType,
          source_id: sourceId,
          name: sourceType === 'hall_of_fame' ? source.player_name : sourceType === 'user' ? source.full_name : source.name,
          description: sourceType === 'hall_of_fame' ? (source.team_name ? `Hall of Fame team: ${source.team_name}` : '') : (source.description || ''),
          class: sourceType === 'hall_of_fame' ? (source.league || '') : (source.class || ''),
          country: source.country || '',
          email: source.email || '',
          picture: sourceType === 'hall_of_fame' ? (source.player_image || '') : (source.picture || ''),
          video: source.video || '',
          created_by: adminUsername
        };
        const { data, error } = await db.from('contender_profiles').insert(profileData).select().single();
        if (error) throw error;
        profile = data;
        if (sourceType !== 'user') {
          const { error: linkError } = await db.from(sourceTable).update({ profile_id: profile.id }).eq('id', sourceId);
          if (linkError) throw linkError;
          if (sourceType === 'hall_of_fame') {
            const { error: historyLinkError } = await db
              .from('hall_of_fame_web')
              .update({ profile_id: profile.id })
              .eq('player_name', source.player_name);
            if (historyLinkError) throw historyLinkError;
          }
        }
      }
    }

    if (!profile) {
      const { data, error } = await db.from('contender_profiles').insert({
        source_type: 'new_user',
        name: name.trim(),
        description: description || '',
        class: className || '',
        country: country || '',
        email: email || '',
        created_by: adminUsername
      }).select().single();
      if (error) throw error;
      profile = data;
    }

    const profileValues = profile;
    if (!profileValues.name || !profileValues.name.trim()) {
      return res.status(400).json({ success: false, error: 'Contender name is required' });
    }

    // Create an event-specific participation row linked to the reusable profile.
    const { data, error } = await db
      .from('contenders')
      .insert({
        event_id: eventId,
        profile_id: profile.id,
        name: profileValues.name.trim(),
        email: profileValues.email || '',
        description: profileValues.description || '',
        class: profileValues.class || '',
        country: profileValues.country || '',
        picture: profileValues.picture || null,
        video: profileValues.video || null,
        total_points: 0,
        created_by: adminUsername
      })
      .select()
      .single();

    if (error) throw error;

    const trophySync = await syncEntriesForContender(data);

    // Send email notification if email provided
    if (profileValues.email && profileValues.email.trim()) {
      try {
        await sendContenderNotification({
          name: profileValues.name.trim(),
          email: profileValues.email.trim(),
          eventName: event.name,
          class: profileValues.class || 'N/A',
          country: profileValues.country || 'N/A'
        });
      } catch (emailErr) {
        // Don't fail the request if email fails
      }
    }

    res.status(201).json({
      success: true,
      message: 'Contender created successfully',
      data: { ...data, trophy_sync: trophySync }
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Get contenders for an event
router.get('/:id/contenders', async (req, res) => {
  try {
    const eventId = req.params.id;

    const { data, error } = await db
      .from('contenders')
      .select('*')
      .eq('event_id', eventId)
      .order('total_points', { ascending: false });


    if (error) throw error;

    res.json({
      success: true,
      data: data || []
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Get vote tables for an event
router.get('/:id/vote-tables', async (req, res) => {
  try {
    const eventId = req.params.id;

    const { data, error } = await db
      .from('vote_tables')
      .select('*')
      .eq('event_id', eventId)
      .order('table_number', { ascending: true });

    if (error) throw error;

    res.json({
      success: true,
      data: data || []
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// ===== CUSTOM POINT TABLES =====
// Create a custom point table (title) for an event
router.post('/:id/point-tables', verifyAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const { title, defaultPoints } = req.body;

    // Check if event is closed
    const eventCheck = await checkEventClosed(eventId);
    if (eventCheck.closed) {
      return res.status(400).json({ success: false, error: eventCheck.error });
    }

    if (!title || title.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Title is required' });
    }

    // Verify event exists
    const { data: event, error: eventError } = await db
      .from('events')
      .select('id')
      .eq('id', eventId)
      .single();

    if (eventError || !event) {
      return res.status(404).json({ success: false, error: 'Event not found' });
    }

    // Insert into point_tables
    const { data, error } = await db
      .from('point_tables')
      .insert({ event_id: eventId, title: title.trim(), default_points: defaultPoints || 0 })
      .select()
      .single();

    if (error) throw error;

    res.status(201).json({ success: true, message: 'Point table created', data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get custom point tables for an event
router.get('/:id/point-tables', async (req, res) => {
  try {
    const eventId = req.params.id;
    const { data, error } = await db
      .from('point_tables')
      .select('*')
      .eq('event_id', eventId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    res.json({ success: true, data: data || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Award points to a contender for a specific point table
router.post('/:id/contenders/:contenderId/points', verifyAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;
    const { pointTableId, points, note } = req.body;

    // Check if event is closed
    const eventCheck = await checkEventClosed(eventId);
    if (eventCheck.closed) {
      return res.status(400).json({ success: false, error: eventCheck.error });
    }

    if (!pointTableId || typeof points !== 'number') {
      return res.status(400).json({ success: false, error: 'pointTableId and numeric points are required' });
    }

    // Verify point table belongs to event
    const { data: pt, error: ptErr } = await db
      .from('point_tables')
      .select('*')
      .eq('id', pointTableId)
      .eq('event_id', eventId)
      .single();

    if (ptErr || !pt) return res.status(404).json({ success: false, error: 'Point table not found for this event' });

    // Verify contender exists and belongs to event
    const { data: contender, error: cErr } = await db
      .from('contenders')
      .select('*')
      .eq('id', contenderId)
      .eq('event_id', eventId)
      .single();

    if (cErr || !contender) return res.status(404).json({ success: false, error: 'Contender not found for this event' });

    // Check if this point table has already been awarded to this contender
    const { data: existingRecord, error: existErr } = await db
      .from('contender_point_records')
      .select('*')
      .eq('contender_id', contenderId)
      .eq('point_table_id', pointTableId)
      .eq('event_id', eventId)
      .single();

    if (!existErr && existingRecord) {
      return res.status(400).json({ success: false, error: 'This point table has already been awarded to this contender. Cannot award the same point table twice.' });
    }

    // Insert a record into contender_point_records (tracking point assignments)
    const { data: rec, error: recErr } = await db
      .from('contender_point_records')
      .insert({ contender_id: contenderId, event_id: eventId, point_table_id: pointTableId, points_awarded: points, voter_ip: req.ip, awarded_at: new Date().toISOString() })
      .select()
      .single();

    if (recErr) throw recErr;

    // Update contender total_points
    const newTotal = (contender.total_points || 0) + points;
    const { error: updErr } = await db
      .from('contenders')
      .update({ total_points: newTotal })
      .eq('id', contenderId);

    if (updErr) throw updErr;

    res.json({ success: true, message: 'Points awarded', data: { record: rec, total_points: newTotal } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get point records for a contender (to check if point table already awarded)
router.get('/:id/contenders/:contenderId/point-records', requireAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;

    const { data: records, error: err } = await db
      .from('contender_point_records')
      .select('*')
      .eq('event_id', eventId)
      .eq('contender_id', contenderId);

    if (err) throw err;

    res.json({ success: true, data: records || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Public event-scoped trophy achievements, without point values.
router.get('/:id/contenders/:contenderId/trophies', async (req, res) => {
  try {
    const { id: eventId, contenderId } = req.params;
    const { data: contender, error: contenderError } = await db
      .from('contenders')
      .select('id, event_id, profile_id, name')
      .eq('id', contenderId)
      .eq('event_id', eventId)
      .maybeSingle();
    if (contenderError) throw contenderError;
    if (!contender) return res.status(404).json({ success: false, error: 'Contender not found in this event' });

    const [
      { data: contenders, error: contendersError },
      { data: entries, error: entriesError },
      { data: records, error: recordsError }
    ] = await Promise.all([
      db.from('contenders')
        .select('id, profile_id, name')
        .eq('event_id', eventId),
      db.from('hall_of_fame_web')
        .select('id, league, team_name, season, player_name, profile_id')
        .eq('event_id', eventId),
      db.from('contender_point_records')
        .select('contender_id, hall_of_fame_entry_id')
        .eq('event_id', eventId)
        .not('hall_of_fame_entry_id', 'is', null)
    ]);

    if (contendersError) throw contendersError;
    if (entriesError) throw entriesError;
    if (recordsError) throw recordsError;

    const contenderByEntryId = new Map(
      (records || [])
        .filter(record => record.hall_of_fame_entry_id)
        .map(record => [record.hall_of_fame_entry_id, record.contender_id])
    );
    const normalizedName = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const trophies = (entries || []).filter(entry => {
      const linkedContenderId = contenderByEntryId.get(entry.id);
      if (linkedContenderId) return linkedContenderId === contender.id;
      if (entry.profile_id && contender.profile_id) {
        return entry.profile_id === contender.profile_id;
      }

      const matchingContenders = (contenders || []).filter(candidate =>
        normalizedName(candidate.name) === normalizedName(entry.player_name)
      );
      return matchingContenders.length === 1 && matchingContenders[0].id === contender.id;
    }).map(entry => ({
      category: entry.league,
      team_name: entry.team_name,
      season: entry.season
    }));

    res.json({ success: true, data: { contender_id: contender.id, trophies } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Admin-only event points breakdown for analytics and downloadable posters.
router.get('/:id/contender-points-breakdown', requireAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const { data: event, error: eventError } = await db
      .from('events')
      .select('id')
      .eq('id', eventId)
      .maybeSingle();
    if (eventError) throw eventError;
    if (!event) return res.status(404).json({ success: false, error: 'Event not found' });

    const [
      { data: contenders, error: contendersError },
      { data: pointRecords, error: pointRecordsError },
      { data: pointTables, error: pointTablesError },
      { data: voteRecords, error: voteRecordsError },
      { data: voteTables, error: voteTablesError }
    ] = await Promise.all([
      db.from('contenders')
        .select('id, name, class, country, picture, event_id')
        .eq('event_id', eventId),
      db.from('contender_point_records')
        .select('contender_id, point_table_id, points_awarded')
        .eq('event_id', eventId),
      db.from('point_tables')
        .select('id, title, trophy_category_id')
        .eq('event_id', eventId),
      db.from('contender_vote_records')
        .select('contender_id, vote_table_id, points_awarded')
        .eq('event_id', eventId),
      db.from('vote_tables')
        .select('id, table_number')
        .eq('event_id', eventId)
    ]);

    if (contendersError) throw contendersError;
    if (pointRecordsError) throw pointRecordsError;
    if (pointTablesError) throw pointTablesError;
    if (voteRecordsError) throw voteRecordsError;
    if (voteTablesError) throw voteTablesError;

    const pointTableNames = new Map((pointTables || []).map(table => [table.id, table]));
    const voteTableNumbers = new Map((voteTables || []).map(table => [table.id, table.table_number]));
    const pointsByContender = new Map();

    const addPoints = (contenderId, key, title, type, points, isTrophy = false) => {
      if (!pointsByContender.has(contenderId)) pointsByContender.set(contenderId, new Map());
      const breakdown = pointsByContender.get(contenderId);
      if (!breakdown.has(key)) breakdown.set(key, { title, type, points: 0, count: 0, is_trophy: isTrophy });
      const item = breakdown.get(key);
      item.points += Number(points) || 0;
      item.count += 1;
    };

    for (const record of pointRecords || []) {
      const pointTable = pointTableNames.get(record.point_table_id);
      const title = pointTable?.title || 'Other points';
      addPoints(
        record.contender_id,
        `award:${record.point_table_id || title}`,
        title,
        'award',
        record.points_awarded,
        Boolean(pointTable?.trophy_category_id)
      );
    }

    for (const vote of voteRecords || []) {
      const tableNumber = voteTableNumbers.get(vote.vote_table_id);
      const title = tableNumber ? `Votes — Table ${tableNumber}` : 'Votes';
      addPoints(
        vote.contender_id,
        `vote:${vote.vote_table_id || title}`,
        title,
        'vote',
        vote.points_awarded
      );
    }

    const data = (contenders || []).map(contender => {
      const breakdown = Array.from(pointsByContender.get(contender.id)?.values() || []);
      const totalPoints = breakdown.reduce((total, item) => total + item.points, 0);
      return {
        ...contender,
        total_points: totalPoints,
        points_breakdown: breakdown
      };
    }).sort((a, b) =>
      b.total_points - a.total_points ||
      String(a.name || '').localeCompare(String(b.name || ''))
    );

    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Get all point awards for a specific point table in an event
router.get('/:id/point-table/:pointTableId/awards', requireAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const pointTableId = req.params.pointTableId;

    const { data: records, error: err } = await db
      .from('contender_point_records')
      .select('*')
      .eq('event_id', eventId)
      .eq('point_table_id', pointTableId);

    if (err) throw err;

    res.json({ success: true, data: records || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update a point record (edit points)
router.put('/:id/contenders/:contenderId/point-records/:recordId', verifyAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;
    const recordId = req.params.recordId;
    const { points_awarded } = req.body;

    if (typeof points_awarded !== 'number') {
      return res.status(400).json({ success: false, error: 'points_awarded must be a number' });
    }

    // Get the old record to calculate difference
    const { data: oldRecord, error: getErr } = await db
      .from('contender_point_records')
      .select('*')
      .eq('id', recordId)
      .eq('event_id', eventId)
      .eq('contender_id', contenderId)
      .single();

    if (getErr || !oldRecord) {
      return res.status(404).json({ success: false, error: 'Point record not found' });
    }
    if (oldRecord.hall_of_fame_entry_id) {
      return res.status(400).json({ success: false, error: 'This point award comes from a Hall of Fame trophy. Edit the trophy achievement or category instead.' });
    }

    // Update the record
    const { data: updated, error: updErr } = await db
      .from('contender_point_records')
      .update({ points_awarded })
      .eq('id', recordId)
      .select()
      .single();

    if (updErr) throw updErr;

    // Update contender total_points (adjust by difference)
    const pointDifference = points_awarded - oldRecord.points_awarded;
    const { data: contender, error: cErr } = await db
      .from('contenders')
      .select('total_points')
      .eq('id', contenderId)
      .single();

    if (!cErr && contender) {
      const newTotal = (contender.total_points || 0) + pointDifference;
      await db
        .from('contenders')
        .update({ total_points: newTotal })
        .eq('id', contenderId);
    }

    res.json({ success: true, message: 'Points updated', data: updated });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete a point record
router.delete('/:id/contenders/:contenderId/point-records/:recordId', verifyAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;
    const recordId = req.params.recordId;

    // Get the record before deleting to adjust total_points
    const { data: record, error: getErr } = await db
      .from('contender_point_records')
      .select('*')
      .eq('id', recordId)
      .eq('event_id', eventId)
      .eq('contender_id', contenderId)
      .single();

    if (getErr || !record) {
      return res.status(404).json({ success: false, error: 'Point record not found' });
    }
    if (record.hall_of_fame_entry_id) {
      return res.status(400).json({ success: false, error: 'This point award comes from a Hall of Fame trophy. Delete the trophy achievement instead.' });
    }

    // Delete the record
    const { error: delErr } = await db
      .from('contender_point_records')
      .delete()
      .eq('id', recordId);

    if (delErr) throw delErr;

    // Update contender total_points (subtract the deleted points)
    const { data: contender, error: cErr } = await db
      .from('contenders')
      .select('total_points')
      .eq('id', contenderId)
      .single();

    if (!cErr && contender) {
      const newTotal = Math.max(0, (contender.total_points || 0) - record.points_awarded);
      await db
        .from('contenders')
        .update({ total_points: newTotal })
        .eq('id', contenderId);
    }

    res.json({ success: true, message: 'Point record deleted', data: { total_points: contender?.total_points || 0 } });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete a vote table by id (admin)
router.delete('/vote-tables/:tableId', verifyAdmin, async (req, res) => {
  try {
    const tableId = req.params.tableId;

    // Verify exists
    const { data: vt, error: getErr } = await db
      .from('vote_tables')
      .select('*')
      .eq('id', tableId)
      .single();

    if (getErr || !vt) {
      return res.status(404).json({ success: false, error: 'Vote table not found' });
    }

    const { error } = await db
      .from('vote_tables')
      .delete()
      .eq('id', tableId);

    if (error) throw error;

    res.json({ success: true, message: 'Vote table deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete a vote table under a specific event (admin)
router.delete('/:id/vote-tables/:tableId', verifyAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const tableId = req.params.tableId;

    // Verify vote table belongs to event
    const { data: vt, error: getErr } = await db
      .from('vote_tables')
      .select('*')
      .eq('id', tableId)
      .eq('event_id', eventId)
      .single();

    if (getErr || !vt) {
      return res.status(404).json({ success: false, error: 'Vote table not found for this event' });
    }

    const { error } = await db
      .from('vote_tables')
      .delete()
      .eq('id', tableId);

    if (error) throw error;

    res.json({ success: true, message: 'Vote table deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Update a contender (admin) - update name, class, country, description, picture URL
router.put('/:id/contenders/:contenderId', verifyAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;
    const { name, description, class: className, country, picture, video } = req.body;

    // Verify contender exists and belongs to event
    const { data: contender, error: getErr } = await db
      .from('contenders')
      .select('*')
      .eq('id', contenderId)
      .eq('event_id', eventId)
      .single();

    if (getErr || !contender) {
      return res.status(404).json({ success: false, error: 'Contender not found for this event' });
    }

    // Build update object with only provided fields
    const updateData = {};
    if (name !== undefined) updateData.name = name.trim();
    if (description !== undefined) updateData.description = description;
    if (className !== undefined) updateData.class = className;
    if (country !== undefined) updateData.country = country;
    if (picture !== undefined) updateData.picture = picture;
    if (video !== undefined) updateData.video = video;

    // Update contender
    const { data: updated, error: updErr } = await db
      .from('contenders')
      .update(updateData)
      .eq('id', contenderId)
      .select()
      .single();

    if (updErr) throw updErr;

    if (contender.profile_id && (picture !== undefined || video !== undefined)) {
      const profileMedia = {};
      if (picture !== undefined) profileMedia.picture = picture;
      if (video !== undefined) profileMedia.video = video;
      const { error: profileErr } = await db
        .from('contender_profiles')
        .update(profileMedia)
        .eq('id', contender.profile_id);
      if (profileErr) throw profileErr;
    }

    // Notify bot if picture or video was updated (image now available)
    if ((picture !== undefined && picture) || (video !== undefined && video)) {
      try {
        const botResponse = await fetch(`http://18.130.30.145:3000/contender/new`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            contender: {
              id: updated.id,
              name: updated.name,
              description: updated.description,
              class: updated.class,
              country: updated.country,
              email: updated.email,
              picture: updated.picture,
              event_id: updated.event_id,
              total_points: updated.total_points,
              sent: updated.sent,
              created_at: updated.created_at
            }
          })
        });

        if (botResponse.ok) {
          console.log(`🤖 [BOT] Successfully notified bot about updated contender: ${updated.name}`);
        } else {
          console.warn(`⚠️ [BOT] Bot notification failed with status: ${botResponse.status}`);
        }
      } catch (botError) {
        console.warn('⚠️ [BOT] Could not notify bot about updated contender:', botError.message);
        // Don't fail the request if bot notification fails
      }
    }

    res.json({
      success: true,
      message: 'Contender updated successfully',
      data: updated
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Upload video for a contender
router.post('/:id/contenders/:contenderId/upload-video', verifyAdmin, upload.single('video'), async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;

    const { data: contender, error: getErr } = await db
      .from('contenders')
      .select('*')
      .eq('id', contenderId)
      .eq('event_id', eventId)
      .single();

    if (getErr || !contender) {
      return res.status(404).json({
        success: false,
        error: 'Contender not found for this event'
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'No video file provided'
      });
    }

    const videoFile = req.file;
    const fileExt = videoFile.originalname.split('.').pop() || 'mp4';
    const fileName = `contender-video_${contenderId}_${Date.now()}.${fileExt}`;

    const { data: uploadData, error: uploadError } = await db.storage
      .from('videos')
      .upload(fileName, videoFile.buffer, {
        contentType: videoFile.mimetype,
        upsert: false
      });

    if (uploadError) {
      return res.status(500).json({ success: false, error: 'Failed to upload video file' });
    }

    const { data: { publicUrl } } = db.storage
      .from('videos')
      .getPublicUrl(uploadData?.path || fileName);

    const { data: updated, error: updErr } = await db
      .from('contenders')
      .update({ video: publicUrl })
      .eq('id', contenderId)
      .select()
      .single();

    if (updErr) throw updErr;

    res.json({
      success: true,
      message: 'Video uploaded successfully',
      data: updated
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Delete a contender under an event (admin)
router.delete('/:id/contenders/:contenderId', verifyAdmin, async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;

    // Verify contender exists and belongs to event
    const { data: contender, error: getErr } = await db
      .from('contenders')
      .select('*')
      .eq('id', contenderId)
      .eq('event_id', eventId)
      .single();

    if (getErr || !contender) {
      return res.status(404).json({ success: false, error: 'Contender not found for this event' });
    }

    const { error } = await db
      .from('contenders')
      .delete()
      .eq('id', contenderId);

    if (error) throw error;

    res.json({ success: true, message: 'Contender deleted' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== VOTING ENDPOINTS =====
// Submit a vote for a contender
router.post('/:id/vote', async (req, res) => {

  try {
  
    
    const { contenderId, voteTableId, fingerprint } = req.body;
    const eventId = req.params.id;
    
    // Get real client IP when behind proxy (check multiple headers for different proxy types)
    let voterIp = req.ip || req.connection.remoteAddress;
    if (req.headers['x-forwarded-for']) {
      voterIp = req.headers['x-forwarded-for'].split(',')[0].trim();
    } else if (req.headers['x-real-ip']) {
      voterIp = req.headers['x-real-ip'];
    } else if (req.headers['cf-connecting-ip']) {
      voterIp = req.headers['cf-connecting-ip'];
    }
    
    // Validate input
    if (!contenderId || !voteTableId) {
      
      return res.status(400).json({
        success: false,
        error: 'Contender ID and Vote Table ID are required'
      });
    }

    

    // Verify event exists and is open
    const { data: event, error: eventError } = await db
      .from('events')
      .select('*')
      .eq('id', eventId)
      .single();

    

    if (eventError || !event) {
      
      return res.status(404).json({
        success: false,
        error: 'Event not found'
      });
    }

    if (event.status !== 'open') {
      
      return res.status(400).json({
        success: false,
        error: 'Voting is not open for this event'
      });
    }

    

    // Verify contender exists and belongs to event
    const { data: contender, error: contenderError } = await db
      .from('contenders')
      .select('*')
      .eq('id', contenderId)
      .eq('event_id', eventId)
      .single();

    

    if (contenderError || !contender) {
      
      return res.status(404).json({
        success: false,
        error: 'Contender not found for this event'
      });
    }

    

    // Verify vote table exists and belongs to event
    const { data: voteTable, error: voteTableError } = await db
      .from('vote_tables')
      .select('*')
      .eq('id', voteTableId)
      .eq('event_id', eventId)
      .single();

    

    if (voteTableError || !voteTable) {
      
      return res.status(404).json({
        success: false,
        error: 'Vote table not found for this event'
      });
    }

    

    // Check for duplicate vote - block ONLY if both voter_ip AND fingerprint match
    // Allow multiple users on same IP if fingerprint is different
    // Old records without fingerprint do not block new users
    let duplicateQuery = db
      .from('contender_vote_records')
      .select('*')
      .eq('event_id', eventId)
      .eq('vote_table_id', voteTableId)
      .eq('voter_ip', voterIp);

    // If fingerprint provided, add it to the check
    if (fingerprint) {
      duplicateQuery = duplicateQuery.eq('fingerprint', fingerprint);
    } else {
      // No fingerprint - only block if existing record also has no fingerprint
      duplicateQuery = duplicateQuery.is('fingerprint', null);
    }

    const { data: existingVote, error: existingVoteError } = await duplicateQuery.limit(1);

    if (existingVoteError) {
      throw existingVoteError;
    }

    if (existingVote && existingVote.length > 0) {
      return res.status(400).json({
        success: false,
        error: 'You have already voted using this vote table'
      });
    }

    // Check if this user (IP + fingerprint combo) has already voted for this contender using any table
    let contenderQuery = db
      .from('contender_vote_records')
      .select('*')
      .eq('event_id', eventId)
      .eq('contender_id', contenderId)
      .eq('voter_ip', voterIp);

    if (fingerprint) {
      contenderQuery = contenderQuery.eq('fingerprint', fingerprint);
    } else {
      contenderQuery = contenderQuery.is('fingerprint', null);
    }

    const { data: existingContenderVote, error: existingContenderVoteError } = await contenderQuery.limit(1);

    if (existingContenderVoteError) {
      throw existingContenderVoteError;
    }

    if (existingContenderVote && existingContenderVote.length > 0) {
      return res.status(400).json({
        success: false,
        error: 'You have already voted for this contender. You must vote for different contenders using different vote tables.'
      });
    }

    

    // Create vote record
    const voteData = {
      event_id: eventId,
      contender_id: contenderId,
      vote_table_id: voteTableId,
      points_awarded: voteTable.points_per_vote,
      voter_ip: voterIp,
      fingerprint: fingerprint || null,
      voted_at: new Date().toISOString()
    };

    

    const { data: voteRecord, error: voteError } = await db
      .from('contender_vote_records')
      .insert(voteData)
      .select()
      .single();

    

    if (voteError) {
      throw voteError;
    }

    

    // Update contender's total points
    const newTotalPoints = (contender.total_points || 0) + voteTable.points_per_vote;

    const { error: updateError } = await db
      .from('contenders')
      .update({ total_points: newTotalPoints })
      .eq('id', contenderId);

    

    if (updateError) {
      throw updateError;
    }

    

    res.status(201).json({
      success: true,
      message: 'Vote submitted successfully',
      data: {
        voteRecord,
        newTotalPoints,
        pointsAwarded: voteTable.points_per_vote
      }
    });

  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Upload video for a contender (fallback if Supabase fails)
router.post('/:id/contenders/:contenderId/upload-video', verifyAdmin, upload.single('video'), async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;

    // Verify contender exists and belongs to event
    const { data: contender, error: getErr } = await db
      .from('contenders')
      .select('*')
      .eq('id', contenderId)
      .eq('event_id', eventId)
      .single();

    if (getErr || !contender) {
      return res.status(404).json({
        success: false,
        error: 'Contender not found for this event'
      });
    }

    // Handle file upload
    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: 'No video file provided'
      });
    }

    const videoFile = req.file;
    
    // For now, we'll store a placeholder URL since we don't have file storage configured
    // In a real deployment, you'd upload to cloud storage (AWS S3, Cloudinary, etc.)
    const videoUrl = `/uploads/videos/${contenderId}_${Date.now()}_${videoFile.originalname}`;

    // Update contender with video URL
    const { data: updated, error: updErr } = await db
      .from('contenders')
      .update({ video: videoUrl })
      .eq('id', contenderId)
      .select()
      .single();

    if (updErr) throw updErr;

    res.json({
      success: true,
      message: 'Video uploaded successfully',
      data: updated
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message
    });
  }
});

// Get vote records for a specific contender
router.get('/:id/contenders/:contenderId/votes', async (req, res) => {
  try {
    const eventId = req.params.id;
    const contenderId = req.params.contenderId;

    const { data: votes, error: err } = await db
      .from('contender_vote_records')
      .select('*')
      .eq('event_id', eventId)
      .eq('contender_id', contenderId);

    if (err) throw err;

    res.json({ success: true, data: votes || [] });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
